import { useMemo, useRef, useState } from "react";
import { useFrame } from "@react-three/fiber";
import { Html } from "@react-three/drei";
import type { Group, Mesh } from "three";

export type AgentStatus = "idle" | "working" | "waiting" | "error";

const STATUS_COLOR: Record<AgentStatus, string> = {
  idle: "#9ca3af",
  working: "#22c55e",
  waiting: "#eab308",
  error: "#ef4444",
};

interface AgentAvatarProps {
  agentId: string;
  name: string;
  position: [number, number, number];
  status: AgentStatus;
  selected: boolean;
  unread: number;
  currentTool: string | null;
  bubble: string | null;
  onSelect: (agentId: string) => void;
}

function robeColorFor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${hash}, 45%, 34%)`;
}

/** Small held/worn prop that telegraphs the agent's role. */
function RoleProp({ agentId }: { agentId: string }) {
  switch (agentId) {
    case "mayor": // gold circlet resting on the hood
      return (
        <mesh position={[0, 1.94, 0]} rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[0.19, 0.035, 8, 20]} />
          <meshStandardMaterial color="#e8c34a" metalness={0.7} roughness={0.3} />
        </mesh>
      );
    case "scribe": // book in right hand
      return (
        <mesh position={[0.4, 0.85, 0.12]} rotation={[0.2, 0, -0.3]} castShadow>
          <boxGeometry args={[0.24, 0.32, 0.07]} />
          <meshStandardMaterial color="#7a3b2e" roughness={0.8} />
        </mesh>
      );
    case "librarian": // rolled scroll in right hand
      return (
        <mesh position={[0.42, 0.82, 0.1]} rotation={[0, 0, Math.PI / 2.4]} castShadow>
          <cylinderGeometry args={[0.055, 0.055, 0.38, 10]} />
          <meshStandardMaterial color="#efe6cf" roughness={0.85} />
        </mesh>
      );
    case "taxcollector": // coin purse + gold coin
      return (
        <group position={[0.4, 0.75, 0.1]}>
          <mesh castShadow>
            <sphereGeometry args={[0.11, 10, 10]} />
            <meshStandardMaterial color="#5e4426" roughness={0.9} />
          </mesh>
          <mesh position={[0.06, 0.13, 0.04]} rotation={[Math.PI / 2.6, 0, 0]}>
            <cylinderGeometry args={[0.05, 0.05, 0.015, 12]} />
            <meshStandardMaterial color="#e8c34a" metalness={0.7} roughness={0.3} />
          </mesh>
        </group>
      );
    case "artisan": // hammer
      return (
        <group position={[0.42, 0.8, 0.1]} rotation={[0, 0, -0.5]}>
          <mesh castShadow>
            <cylinderGeometry args={[0.03, 0.03, 0.45, 6]} />
            <meshStandardMaterial color="#6b4e2e" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.24, 0]} castShadow>
            <boxGeometry args={[0.2, 0.11, 0.11]} />
            <meshStandardMaterial color="#8d959e" metalness={0.6} roughness={0.35} />
          </mesh>
        </group>
      );
    case "builder": // pickaxe
      return (
        <group position={[0.42, 0.85, 0.1]} rotation={[0, 0, -0.4]}>
          <mesh castShadow>
            <cylinderGeometry args={[0.03, 0.03, 0.55, 6]} />
            <meshStandardMaterial color="#6b4e2e" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.28, 0]} rotation={[Math.PI / 2, 0, 0]} castShadow>
            <torusGeometry args={[0.16, 0.035, 6, 12, Math.PI]} />
            <meshStandardMaterial color="#8d959e" metalness={0.6} roughness={0.35} />
          </mesh>
        </group>
      );
    default:
      return null;
  }
}

export function AgentAvatar({
  agentId,
  name,
  position,
  status,
  selected,
  unread,
  currentTool,
  bubble,
  onSelect,
}: AgentAvatarProps) {
  const groupRef = useRef<Group>(null);
  const ringRef = useRef<Mesh>(null);
  const [hovered, setHovered] = useState(false);
  const statusColor = STATUS_COLOR[status];
  const robeColor = useMemo(() => robeColorFor(name), [name]);
  const phase = useMemo(() => Math.random() * Math.PI * 2, []);

  useFrame((state) => {
    const t = state.clock.elapsedTime;
    if (groupRef.current) {
      const speed = status === "working" ? 5 : 1.6;
      const amount = status === "working" ? 0.06 : 0.025;
      groupRef.current.position.y = Math.abs(Math.sin(t * speed + phase)) * amount;
      groupRef.current.rotation.z = Math.sin(t * 0.9 + phase) * 0.02;
    }
    if (ringRef.current) {
      ringRef.current.rotation.z = t * (status === "working" ? 2 : 0.3);
      const pulse = status === "working" ? 1 + Math.sin(t * 4) * 0.1 : 1;
      ringRef.current.scale.setScalar(pulse);
    }
  });

  return (
    <group position={position}>
      {/* selection / hover ring on the ground */}
      {(selected || hovered) && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.02, 0]}>
          <ringGeometry args={[0.5, 0.62, 32]} />
          <meshBasicMaterial color={selected ? "#60a5fa" : "#ffffff"} transparent opacity={0.85} />
        </mesh>
      )}

      <group
        ref={groupRef}
        onClick={(e) => {
          e.stopPropagation();
          onSelect(agentId);
        }}
        onPointerOver={(e) => {
          e.stopPropagation();
          setHovered(true);
          document.body.style.cursor = "pointer";
        }}
        onPointerOut={() => {
          setHovered(false);
          document.body.style.cursor = "auto";
        }}
      >
        {/* robe: flared cylinder */}
        <mesh position={[0, 0.62, 0]} castShadow>
          <cylinderGeometry args={[0.22, 0.44, 1.15, 12]} />
          <meshStandardMaterial color={robeColor} roughness={0.9} />
        </mesh>
        {/* belt */}
        <mesh position={[0, 0.78, 0]} rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[0.265, 0.028, 8, 20]} />
          <meshStandardMaterial color="#3a2c1a" roughness={0.7} />
        </mesh>
        {/* arms */}
        <mesh position={[-0.3, 0.92, 0]} rotation={[0, 0, 0.5]} castShadow>
          <capsuleGeometry args={[0.07, 0.4, 4, 8]} />
          <meshStandardMaterial color={robeColor} roughness={0.9} />
        </mesh>
        <mesh position={[0.3, 0.92, 0]} rotation={[0, 0, -0.5]} castShadow>
          <capsuleGeometry args={[0.07, 0.4, 4, 8]} />
          <meshStandardMaterial color={robeColor} roughness={0.9} />
        </mesh>
        {/* hands */}
        <mesh position={[-0.42, 0.74, 0]}>
          <sphereGeometry args={[0.07, 10, 10]} />
          <meshStandardMaterial color="#f0c8a0" roughness={0.9} />
        </mesh>
        <mesh position={[0.42, 0.74, 0]}>
          <sphereGeometry args={[0.07, 10, 10]} />
          <meshStandardMaterial color="#f0c8a0" roughness={0.9} />
        </mesh>
        {/* head */}
        <mesh position={[0, 1.42, 0]} castShadow>
          <sphereGeometry args={[0.23, 20, 20]} />
          <meshStandardMaterial color="#f0c8a0" roughness={0.9} />
        </mesh>
        {/* eyes */}
        <mesh position={[-0.08, 1.46, 0.2]}>
          <sphereGeometry args={[0.028, 8, 8]} />
          <meshStandardMaterial color="#26221c" roughness={0.4} />
        </mesh>
        <mesh position={[0.08, 1.46, 0.2]}>
          <sphereGeometry args={[0.028, 8, 8]} />
          <meshStandardMaterial color="#26221c" roughness={0.4} />
        </mesh>
        {/* hood */}
        <mesh position={[0, 1.72, -0.02]} rotation={[0.15, 0, 0]} castShadow>
          <coneGeometry args={[0.25, 0.42, 12]} />
          <meshStandardMaterial color={robeColor} roughness={0.9} />
        </mesh>

        <RoleProp agentId={agentId} />
      </group>

      {/* status ring */}
      <mesh ref={ringRef} position={[0, 2.15, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.3, 0.04, 8, 32]} />
        <meshStandardMaterial
          color={statusColor}
          emissive={statusColor}
          emissiveIntensity={1.2}
        />
      </mesh>
      <pointLight
        position={[0, 2.15, 0]}
        color={statusColor}
        intensity={status === "working" ? 2 : 0.4}
        distance={2}
      />

      <Html position={[0, 2.5, 0]} center distanceFactor={10} zIndexRange={[4, 0]}>
        <div className="agent-label">
          {name} · {status === "working" && currentTool ? currentTool : status}
          {unread > 0 && <span className="avatar-unread">{unread}</span>}
        </div>
      </Html>

      {bubble && (
        <Html position={[0.55, 2.25, 0]} distanceFactor={9} zIndexRange={[4, 0]}>
          <div className="speech-bubble">{bubble}</div>
        </Html>
      )}
    </group>
  );
}
