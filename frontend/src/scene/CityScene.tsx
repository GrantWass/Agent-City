import { useEffect, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { OrbitControls, Sky, Sparkles } from "@react-three/drei";
import { Vector3, type Group } from "three";
import type { OrbitControls as OrbitControlsImpl } from "three-stdlib";
import { Buildings, landmarkDoor } from "./Buildings";
import { SkyExtras } from "./SkyExtras";
import { AgentAvatar, type AgentStatus } from "./AgentAvatar";
import type { AgentEvent } from "../api";

interface SceneAgent {
  id: string;
  name: string;
  status: AgentStatus;
}

interface CitySceneProps {
  agents: SceneAgent[];
  selectedId: string | null;
  unread: Record<string, number>;
  currentTool: Record<string, string>;
  onSelect: (agentId: string) => void;
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

const PLAZA_RADIUS = 2.6;
const WALK_SPEED = 1.4;
const INTERACTION_MS = 15000;

/** Where each agent goes when it's working. Unlisted agents stay around the plaza. */
const WORKPLACES: Record<string, [number, number, number]> = {
  mayor: landmarkDoor("townhall"),
  artisan: landmarkDoor("forge"),
  builder: landmarkDoor("watchtower"), // the village keeper surveys from the gate tower
  scribe: [landmarkDoor("townhall")[0] - 1.6, 0, landmarkDoor("townhall")[2] + 0.8],
  librarian: landmarkDoor("library"),
  taxcollector: landmarkDoor("church"),
};

function homePosition(index: number, total: number): [number, number, number] {
  if (total <= 1) return [PLAZA_RADIUS, 0, 0];
  const angle = (index / total) * Math.PI * 2;
  return [Math.cos(angle) * PLAZA_RADIUS, 0, Math.sin(angle) * PLAZA_RADIUS];
}

function lerpAngle(a: number, b: number, t: number): number {
  const d = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + d * t;
}

interface Interaction {
  to: string;
  until: number;
}

interface WalkingAgentProps {
  agent: SceneAgent;
  home: [number, number, number];
  positionsRef: React.RefObject<Map<string, Vector3>>;
  interactionsRef: React.RefObject<Map<string, Interaction>>;
  selected: boolean;
  unread: number;
  currentTool: string | null;
  bubble: string | null;
  onSelect: (agentId: string) => void;
}

function WalkingAgent({
  agent,
  home,
  positionsRef,
  interactionsRef,
  selected,
  unread,
  currentTool,
  bubble,
  onSelect,
}: WalkingAgentProps) {
  const groupRef = useRef<Group>(null);
  const pos = useRef(new Vector3(...home));
  const wanderTarget = useRef(new Vector3(...home));
  const nextWanderAt = useRef(0);
  const scratch = useRef(new Vector3());

  useFrame((state, delta) => {
    if (!groupRef.current) return;
    const t = state.clock.elapsedTime;

    // Decide where this agent wants to be right now.
    let target = wanderTarget.current;
    const interaction = interactionsRef.current?.get(agent.id);
    if (interaction && interaction.until > Date.now()) {
      const other = positionsRef.current?.get(interaction.to);
      if (other) {
        // Stand just shy of the other agent, on our side of them.
        scratch.current.copy(pos.current).sub(other);
        scratch.current.y = 0;
        if (scratch.current.lengthSq() < 1e-4) scratch.current.set(1, 0, 0);
        scratch.current.normalize().multiplyScalar(0.95);
        target = scratch.current.add(other);
      }
    } else if (agent.status === "working" && WORKPLACES[agent.id]) {
      const [wx, , wz] = WORKPLACES[agent.id];
      target = scratch.current.set(wx, 0, wz);
    } else {
      // Idle: amble around the plaza.
      if (t > nextWanderAt.current) {
        nextWanderAt.current = t + 5 + Math.random() * 7;
        const angle = Math.random() * Math.PI * 2;
        const r = 1.6 + Math.random() * 2.6;
        wanderTarget.current.set(Math.cos(angle) * r, 0, Math.sin(angle) * r);
      }
      target = wanderTarget.current;
    }

    // Step toward the target and face the direction of travel.
    const dx = target.x - pos.current.x;
    const dz = target.z - pos.current.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 0.08) {
      const step = Math.min(dist, WALK_SPEED * delta);
      pos.current.x += (dx / dist) * step;
      pos.current.z += (dz / dist) * step;
      groupRef.current.rotation.y = lerpAngle(
        groupRef.current.rotation.y,
        Math.atan2(dx, dz),
        0.12
      );
    }

    groupRef.current.position.copy(pos.current);
    positionsRef.current?.set(agent.id, pos.current);
  });

  return (
    <group ref={groupRef} position={home}>
      <AgentAvatar
        agentId={agent.id}
        name={agent.name}
        status={agent.status}
        position={[0, 0, 0]}
        selected={selected}
        unread={unread}
        currentTool={currentTool}
        bubble={bubble}
        onSelect={onSelect}
      />
    </group>
  );
}

/** Glides the orbit-controls target toward the selected agent's live position. */
function CameraRig({
  selectedId,
  positionsRef,
}: {
  selectedId: string | null;
  positionsRef: React.RefObject<Map<string, Vector3>>;
}) {
  const controls = useThree((state) => state.controls) as OrbitControlsImpl | null;
  const goal = useRef(new Vector3(0, 1.2, 0));

  useFrame(() => {
    if (!controls || !selectedId) return;
    const p = positionsRef.current?.get(selectedId);
    if (!p) return;
    goal.current.set(p.x, 1.2, p.z);
    controls.target.lerp(goal.current, 0.06);
    controls.update();
  });

  return null;
}

const BUBBLE_MS = 5000;
const SKY_HAZE = "#d9c9ad"; // warm golden-hour haze

export function CityScene({
  agents,
  selectedId,
  unread,
  currentTool,
  onSelect,
  onEvent,
}: CitySceneProps) {
  const [bubbles, setBubbles] = useState<Record<string, string>>({});
  const positionsRef = useRef(new Map<string, Vector3>());
  const interactionsRef = useRef(new Map<string, Interaction>());

  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const off = onEvent((event) => {
      if (event.type === "interaction") {
        interactionsRef.current.set(event.fromId, {
          to: event.toId,
          until: Date.now() + INTERACTION_MS,
        });
        return;
      }
      if (event.type !== "message") return;
      // Bubbles are plain speech: strip markdown syntax and squash whitespace.
      const plain = event.content
        .replace(/```[\s\S]*?```/g, " [code] ")
        .replace(/[*_`#>]+/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
      const text = plain.length > 90 ? `${plain.slice(0, 90)}…` : plain;
      if (!text) return;
      setBubbles((prev) => ({ ...prev, [event.agentId]: text }));
      timers.push(
        setTimeout(() => {
          setBubbles((prev) => {
            const next = { ...prev };
            if (next[event.agentId] === text) delete next[event.agentId];
            return next;
          });
        }, BUBBLE_MS)
      );
    });
    return () => {
      off();
      timers.forEach(clearTimeout);
    };
  }, [onEvent]);

  return (
    <Canvas shadows camera={{ position: [10, 8, 10], fov: 50 }}>
      <color attach="background" args={[SKY_HAZE]} />
      <fogExp2 attach="fog" args={[SKY_HAZE, 0.011]} />
      {/* Low sun for a permanent golden hour. */}
      <Sky sunPosition={[15, 6, 8]} turbidity={5} rayleigh={2} />
      <ambientLight intensity={0.75} color="#ffe4c2" />
      <directionalLight
        position={[15, 10, 8]}
        intensity={1.7}
        color="#ffd9a0"
        castShadow
        shadow-mapSize={[2048, 2048]}
      />
      <hemisphereLight args={["#cfe0f0", "#5a4a33", 0.35]} />
      {/* Drifting motes catching the evening light. */}
      <Sparkles
        count={70}
        scale={[30, 5, 30]}
        position={[0, 2.5, 0]}
        size={2.2}
        speed={0.25}
        opacity={0.55}
        color="#ffe9b0"
      />

      {/* Ground extends well past the fog's visible range so it never appears to end. */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[400, 400]} />
        <meshStandardMaterial color="#59794a" roughness={1} />
      </mesh>

      {/* Plaza base: mortar tone showing through the cobble gaps. */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.01, 0]} receiveShadow>
        <circleGeometry args={[4.5, 32]} />
        <meshStandardMaterial color="#847763" roughness={1} />
      </mesh>

      <Buildings />
      <SkyExtras />
      {agents.map((agent, i) => (
        <WalkingAgent
          key={agent.id}
          agent={agent}
          home={homePosition(i, agents.length)}
          positionsRef={positionsRef}
          interactionsRef={interactionsRef}
          selected={agent.id === selectedId}
          unread={unread[agent.id] ?? 0}
          currentTool={currentTool[agent.id] ?? null}
          bubble={bubbles[agent.id] ?? null}
          onSelect={onSelect}
        />
      ))}

      <OrbitControls
        makeDefault
        enablePan
        maxPolarAngle={Math.PI / 2.1}
        minDistance={3}
        maxDistance={26}
      />
      <CameraRig selectedId={selectedId} positionsRef={positionsRef} />
    </Canvas>
  );
}
