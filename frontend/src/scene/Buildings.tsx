import { useLayoutEffect, useMemo, useRef } from "react";
import { Color, Object3D, type InstancedMesh } from "three";

/** Landmark positions, exported so the scene can send agents to their workplaces. */
export const LANDMARKS: Record<string, [number, number, number]> = {
  townhall: [7, 0, -7],
  library: [-7, 0, 7],
  forge: [7.5, 0, 7.5],
  watchtower: [2.9, 0, -12.5], // gate tower at the north road entrance
  church: [-9, 0, -9],
  well: [0, 0, 0],
};

/** Where an agent stands when "at" a landmark: nudged from the building toward the plaza. */
export function landmarkDoor(key: string): [number, number, number] {
  const [x, , z] = LANDMARKS[key] ?? LANDMARKS.well;
  const d = Math.hypot(x, z) || 1;
  const inset = 2.2;
  return [x - (x / d) * inset, 0, z - (z / d) * inset];
}

interface CottageSpec {
  position: [number, number, number];
  rotationY: number;
  wallSize: [number, number, number];
  roofHeight: number;
  wallColor: string;
  roofColor: string;
  hasChimney: boolean;
}

interface TreeSpec {
  position: [number, number, number];
  scale: number;
  round: boolean;
}

interface FlowerSpec {
  position: [number, number, number];
  color: string;
}

const FLOWER_COLORS = ["#e8828c", "#e8d24a", "#f2f2e8", "#b48ce8", "#e8a04a"];

const WALL_COLORS = ["#e3d5b3", "#d8c8a8", "#ecdfc3", "#cbb894"];
const ROOF_COLORS = ["#7a4430", "#6b3a2a", "#5c3324", "#556042"];
const TIMBER = "#4a3524";

const TOWN_RADIUS = 16;

function isPlaza(px: number, pz: number) {
  return Math.hypot(px, pz) < 5.5;
}

function isRoad(px: number, pz: number) {
  return Math.abs(px) < 1.6 || Math.abs(pz) < 1.6;
}

function isOutsideTown(px: number, pz: number) {
  return Math.hypot(px, pz) > TOWN_RADIUS;
}

function isNearLandmark(px: number, pz: number) {
  return Object.values(LANDMARKS).some(
    ([lx, , lz]) => Math.hypot(px - lx, pz - lz) < 3.2
  );
}

function generateVillage(gridSize: number, spacing: number) {
  const cottages: CottageSpec[] = [];
  const trees: TreeSpec[] = [];
  const half = (gridSize * spacing) / 2;

  for (let x = 0; x < gridSize; x++) {
    for (let z = 0; z < gridSize; z++) {
      const px = x * spacing - half + (Math.random() - 0.5) * 0.8;
      const pz = z * spacing - half + (Math.random() - 0.5) * 0.8;
      if (isPlaza(px, pz) || isRoad(px, pz) || isOutsideTown(px, pz) || isNearLandmark(px, pz))
        continue;

      const roll = Math.random();
      if (roll < 0.2) {
        continue;
      } else if (roll < 0.38) {
        trees.push({
          position: [px, 0, pz],
          scale: 0.8 + Math.random() * 0.7,
          round: Math.random() < 0.4,
        });
        continue;
      }

      const wallHeight = 1.2 + Math.random() * 0.7;
      cottages.push({
        position: [px, wallHeight / 2, pz],
        rotationY: (Math.floor(Math.random() * 4) * Math.PI) / 2 + (Math.random() - 0.5) * 0.2,
        wallSize: [1.7 + Math.random() * 0.7, wallHeight, 1.7 + Math.random() * 0.7],
        roofHeight: 0.9 + Math.random() * 0.5,
        wallColor: WALL_COLORS[Math.floor(Math.random() * WALL_COLORS.length)],
        roofColor: ROOF_COLORS[Math.floor(Math.random() * ROOF_COLORS.length)],
        hasChimney: Math.random() < 0.45,
      });
    }
  }

  const flowers: FlowerSpec[] = [];
  while (flowers.length < 45) {
    const angle = Math.random() * Math.PI * 2;
    const r = 5.5 + Math.random() * 9.5;
    const px = Math.cos(angle) * r;
    const pz = Math.sin(angle) * r;
    if (isRoad(px, pz) || isNearLandmark(px, pz)) continue;
    flowers.push({
      position: [px, 0, pz],
      color: FLOWER_COLORS[Math.floor(Math.random() * FLOWER_COLORS.length)],
    });
  }

  return { cottages, trees, flowers };
}

function Cottage({
  position,
  rotationY,
  wallSize,
  roofHeight,
  wallColor,
  roofColor,
  hasChimney,
}: CottageSpec) {
  const [width, wallHeight, depth] = wallSize;
  const roofRadius = Math.hypot(width, depth) * 0.68;
  const beam = 0.09;

  return (
    <group position={position} rotation={[0, rotationY, 0]}>
      <mesh castShadow receiveShadow>
        <boxGeometry args={wallSize} />
        <meshStandardMaterial color={wallColor} roughness={0.95} />
      </mesh>

      {/* corner timber beams */}
      {[
        [width / 2, depth / 2],
        [width / 2, -depth / 2],
        [-width / 2, depth / 2],
        [-width / 2, -depth / 2],
      ].map(([bx, bz], i) => (
        <mesh key={i} position={[bx, 0, bz]} castShadow>
          <boxGeometry args={[beam, wallHeight, beam]} />
          <meshStandardMaterial color={TIMBER} roughness={0.9} />
        </mesh>
      ))}
      {/* horizontal band */}
      <mesh position={[0, wallHeight * 0.12, 0]}>
        <boxGeometry args={[width + beam * 0.6, beam, depth + beam * 0.6]} />
        <meshStandardMaterial color={TIMBER} roughness={0.9} />
      </mesh>

      {/* door on front face */}
      <mesh position={[0, -wallHeight / 2 + 0.34, depth / 2 + 0.01]}>
        <boxGeometry args={[0.34, 0.68, 0.04]} />
        <meshStandardMaterial color="#3a2a18" roughness={0.9} />
      </mesh>
      {/* window */}
      <mesh position={[width * 0.28, wallHeight * 0.14, depth / 2 + 0.01]}>
        <boxGeometry args={[0.24, 0.24, 0.03]} />
        <meshStandardMaterial color="#8a7346" emissive="#ffb84d" emissiveIntensity={0.25} />
      </mesh>

      {/* hip roof with overhang */}
      <mesh
        position={[0, wallHeight / 2 + roofHeight / 2, 0]}
        rotation={[0, Math.PI / 4, 0]}
        castShadow
      >
        <coneGeometry args={[roofRadius, roofHeight, 4]} />
        <meshStandardMaterial color={roofColor} roughness={0.85} flatShading />
      </mesh>

      {hasChimney && (
        <mesh position={[width * 0.25, wallHeight / 2 + roofHeight * 0.75, 0]} castShadow>
          <boxGeometry args={[0.18, 0.5, 0.18]} />
          <meshStandardMaterial color="#8b8078" roughness={0.95} />
        </mesh>
      )}
    </group>
  );
}

function Tree({ position, scale, round }: TreeSpec) {
  if (round) {
    return (
      <group position={position} scale={scale}>
        <mesh position={[0, 0.55, 0]} castShadow>
          <cylinderGeometry args={[0.1, 0.15, 1.1, 6]} />
          <meshStandardMaterial color="#5b4228" roughness={0.95} />
        </mesh>
        <mesh position={[0, 1.5, 0]} castShadow>
          <sphereGeometry args={[0.75, 8, 7]} />
          <meshStandardMaterial color="#4e7233" roughness={0.9} flatShading />
        </mesh>
        <mesh position={[0.35, 1.8, 0.2]} castShadow>
          <sphereGeometry args={[0.45, 7, 6]} />
          <meshStandardMaterial color="#5a8039" roughness={0.9} flatShading />
        </mesh>
      </group>
    );
  }
  return (
    <group position={position} scale={scale}>
      <mesh position={[0, 0.5, 0]} castShadow>
        <cylinderGeometry args={[0.09, 0.13, 1, 6]} />
        <meshStandardMaterial color="#5b4228" roughness={0.95} />
      </mesh>
      <mesh position={[0, 1.35, 0]} castShadow>
        <coneGeometry args={[0.65, 1.5, 7]} />
        <meshStandardMaterial color="#3d5c2e" roughness={0.9} flatShading />
      </mesh>
      <mesh position={[0, 2.05, 0]} castShadow>
        <coneGeometry args={[0.45, 1.0, 7]} />
        <meshStandardMaterial color="#47692f" roughness={0.9} flatShading />
      </mesh>
    </group>
  );
}

function Flower({ position, color }: FlowerSpec) {
  return (
    <group position={position}>
      <mesh position={[0, 0.07, 0]}>
        <cylinderGeometry args={[0.012, 0.012, 0.14, 4]} />
        <meshStandardMaterial color="#4e7233" roughness={0.9} />
      </mesh>
      <mesh position={[0, 0.16, 0]}>
        <sphereGeometry args={[0.045, 6, 6]} />
        <meshStandardMaterial color={color} roughness={0.8} />
      </mesh>
    </group>
  );
}

function LampPost({ position }: { position: [number, number, number] }) {
  return (
    <group position={position}>
      <mesh position={[0, 0.7, 0]} castShadow>
        <cylinderGeometry args={[0.045, 0.06, 1.4, 6]} />
        <meshStandardMaterial color={TIMBER} roughness={0.9} />
      </mesh>
      <mesh position={[0, 1.45, 0]}>
        <boxGeometry args={[0.18, 0.22, 0.18]} />
        <meshStandardMaterial
          color="#ffd27a"
          emissive="#ffb347"
          emissiveIntensity={1.4}
          roughness={0.4}
        />
      </mesh>
      <mesh position={[0, 1.6, 0]} castShadow>
        <coneGeometry args={[0.16, 0.14, 4]} />
        <meshStandardMaterial color="#3a2c1a" roughness={0.9} />
      </mesh>
      <pointLight position={[0, 1.45, 0]} color="#ffb347" intensity={1.1} distance={3.5} />
    </group>
  );
}

function Barrel({ position }: { position: [number, number, number] }) {
  return (
    <group position={position}>
      <mesh position={[0, 0.26, 0]} castShadow>
        <cylinderGeometry args={[0.18, 0.15, 0.52, 9]} />
        <meshStandardMaterial color="#7a5a34" roughness={0.9} />
      </mesh>
      <mesh position={[0, 0.38, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.175, 0.014, 6, 12]} />
        <meshStandardMaterial color="#4c4038" metalness={0.4} roughness={0.6} />
      </mesh>
      <mesh position={[0, 0.14, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.165, 0.014, 6, 12]} />
        <meshStandardMaterial color="#4c4038" metalness={0.4} roughness={0.6} />
      </mesh>
    </group>
  );
}

function MarketStall({
  position,
  rotationY,
  canopyColor,
}: {
  position: [number, number, number];
  rotationY: number;
  canopyColor: string;
}) {
  return (
    <group position={position} rotation={[0, rotationY, 0]}>
      {/* table */}
      <mesh position={[0, 0.42, 0]} castShadow>
        <boxGeometry args={[1.3, 0.08, 0.8]} />
        <meshStandardMaterial color="#8a6a40" roughness={0.9} />
      </mesh>
      {[-0.55, 0.55].map((x) =>
        [-0.3, 0.3].map((z) => (
          <mesh key={`${x}${z}`} position={[x, 0.2, z]}>
            <boxGeometry args={[0.07, 0.4, 0.07]} />
            <meshStandardMaterial color={TIMBER} roughness={0.9} />
          </mesh>
        ))
      )}
      {/* canopy poles + tilted awning */}
      {[-0.6, 0.6].map((x) => (
        <mesh key={x} position={[x, 0.85, -0.35]}>
          <cylinderGeometry args={[0.03, 0.03, 1.3, 5]} />
          <meshStandardMaterial color={TIMBER} roughness={0.9} />
        </mesh>
      ))}
      <mesh position={[0, 1.42, 0.05]} rotation={[0.35, 0, 0]} castShadow>
        <boxGeometry args={[1.45, 0.04, 1.0]} />
        <meshStandardMaterial color={canopyColor} roughness={0.85} />
      </mesh>
      {/* wares */}
      <mesh position={[-0.3, 0.53, 0.1]} castShadow>
        <boxGeometry args={[0.22, 0.14, 0.22]} />
        <meshStandardMaterial color="#b0413e" roughness={0.85} />
      </mesh>
      <mesh position={[0.2, 0.53, -0.1]} castShadow>
        <boxGeometry args={[0.18, 0.12, 0.18]} />
        <meshStandardMaterial color="#d9a441" roughness={0.85} />
      </mesh>
      <mesh position={[0.42, 0.51, 0.18]} castShadow>
        <sphereGeometry args={[0.09, 8, 8]} />
        <meshStandardMaterial color="#6a8f3c" roughness={0.85} />
      </mesh>
    </group>
  );
}

function Well() {
  return (
    <group position={[0, 0, 0]}>
      <mesh position={[0, 0.3, 0]} castShadow>
        <cylinderGeometry args={[0.55, 0.6, 0.6, 10]} />
        <meshStandardMaterial color="#8b8078" roughness={0.95} flatShading />
      </mesh>
      <mesh position={[0, 0.61, 0]}>
        <cylinderGeometry args={[0.42, 0.42, 0.02, 10]} />
        <meshStandardMaterial color="#1d2b38" roughness={0.3} />
      </mesh>
      {[-0.45, 0.45].map((x) => (
        <mesh key={x} position={[x, 1.0, 0]} castShadow>
          <boxGeometry args={[0.08, 0.9, 0.08]} />
          <meshStandardMaterial color={TIMBER} roughness={0.9} />
        </mesh>
      ))}
      <mesh position={[0, 1.55, 0]} rotation={[0, Math.PI / 4, 0]} castShadow>
        <coneGeometry args={[0.75, 0.45, 4]} />
        <meshStandardMaterial color="#6b3a2a" roughness={0.85} flatShading />
      </mesh>
    </group>
  );
}

function Church() {
  return (
    <group position={[-9, 0, -9]} rotation={[0, Math.PI / 4, 0]}>
      {/* nave */}
      <mesh position={[0, 1.1, 0.8]} castShadow receiveShadow>
        <boxGeometry args={[2.4, 2.2, 3.6]} />
        <meshStandardMaterial color="#cfc5b4" roughness={0.95} />
      </mesh>
      <mesh position={[0, 2.7, 0.8]} rotation={[0, Math.PI / 4, 0]} castShadow>
        <coneGeometry args={[2.1, 1.2, 4]} />
        <meshStandardMaterial color="#5c3324" roughness={0.85} flatShading />
      </mesh>
      {/* tower */}
      <mesh position={[0, 2.2, -1.8]} castShadow>
        <boxGeometry args={[1.3, 4.4, 1.3]} />
        <meshStandardMaterial color="#c4b9a6" roughness={0.95} />
      </mesh>
      <mesh position={[0, 5.1, -1.8]} rotation={[0, Math.PI / 4, 0]} castShadow>
        <coneGeometry args={[1.15, 1.4, 4]} />
        <meshStandardMaterial color="#4f5a3a" roughness={0.85} flatShading />
      </mesh>
      {/* cross */}
      <mesh position={[0, 6.1, -1.8]}>
        <boxGeometry args={[0.06, 0.5, 0.06]} />
        <meshStandardMaterial color="#d9c87a" metalness={0.5} roughness={0.4} />
      </mesh>
      <mesh position={[0, 6.18, -1.8]}>
        <boxGeometry args={[0.28, 0.06, 0.06]} />
        <meshStandardMaterial color="#d9c87a" metalness={0.5} roughness={0.4} />
      </mesh>
    </group>
  );
}

function TownHall() {
  const [x, , z] = LANDMARKS.townhall;
  return (
    <group position={[x, 0, z]} rotation={[0, -Math.PI / 4, 0]}>
      <mesh position={[0, 1.1, 0]} castShadow receiveShadow>
        <boxGeometry args={[3.4, 2.2, 2.6]} />
        <meshStandardMaterial color="#e8dbbc" roughness={0.95} />
      </mesh>
      {[-1.7, 1.7].map((bx) => (
        <mesh key={bx} position={[bx, 1.1, 0]} castShadow>
          <boxGeometry args={[0.12, 2.2, 0.12]} />
          <meshStandardMaterial color={TIMBER} roughness={0.9} />
        </mesh>
      ))}
      <mesh position={[0, 1.32, 1.31]}>
        <boxGeometry args={[3.4, 0.1, 0.06]} />
        <meshStandardMaterial color={TIMBER} roughness={0.9} />
      </mesh>
      <mesh position={[0, 0.45, 1.31]}>
        <boxGeometry args={[0.5, 0.9, 0.05]} />
        <meshStandardMaterial color="#3a2a18" roughness={0.9} />
      </mesh>
      <mesh position={[0, 2.85, 0]} rotation={[0, Math.PI / 4, 0]} castShadow>
        <coneGeometry args={[2.6, 1.5, 4]} />
        <meshStandardMaterial color="#7a4430" roughness={0.85} flatShading />
      </mesh>
      {/* banner */}
      <mesh position={[0, 2.1, 1.36]}>
        <boxGeometry args={[0.3, 0.55, 0.03]} />
        <meshStandardMaterial color="#5b73a8" roughness={0.8} />
      </mesh>
    </group>
  );
}

function Library() {
  const [x, , z] = LANDMARKS.library;
  return (
    <group position={[x, 0, z]} rotation={[0, Math.PI - Math.PI / 4, 0]}>
      <mesh position={[0, 1.0, 0]} castShadow receiveShadow>
        <boxGeometry args={[2.8, 2.0, 2.2]} />
        <meshStandardMaterial color="#d4c6a5" roughness={0.95} />
      </mesh>
      {/* tall arched-ish windows */}
      {[-0.8, 0, 0.8].map((wx) => (
        <mesh key={wx} position={[wx, 1.1, 1.11]}>
          <boxGeometry args={[0.32, 0.7, 0.04]} />
          <meshStandardMaterial color="#8a7346" emissive="#ffb84d" emissiveIntensity={0.3} />
        </mesh>
      ))}
      <mesh position={[0, 0.4, 1.11]}>
        <boxGeometry args={[0.44, 0.8, 0.04]} />
        <meshStandardMaterial color="#3a2a18" roughness={0.9} />
      </mesh>
      <mesh position={[0, 2.5, 0]} rotation={[0, Math.PI / 4, 0]} castShadow>
        <coneGeometry args={[2.15, 1.2, 4]} />
        <meshStandardMaterial color="#4a5d7a" roughness={0.85} flatShading />
      </mesh>
    </group>
  );
}

function Forge() {
  const [x, , z] = LANDMARKS.forge;
  return (
    <group position={[x, 0, z]} rotation={[0, Math.PI + Math.PI / 4, 0]}>
      <mesh position={[0, 0.9, 0]} castShadow receiveShadow>
        <boxGeometry args={[2.6, 1.8, 2.2]} />
        <meshStandardMaterial color="#a89880" roughness={0.95} />
      </mesh>
      <mesh position={[0, 2.25, 0]} rotation={[0, Math.PI / 4, 0]} castShadow>
        <coneGeometry args={[2.0, 1.1, 4]} />
        <meshStandardMaterial color="#4d3a2c" roughness={0.85} flatShading />
      </mesh>
      {/* big chimney with ember glow */}
      <mesh position={[0.8, 2.4, 0]} castShadow>
        <boxGeometry args={[0.35, 1.3, 0.35]} />
        <meshStandardMaterial color="#6f6157" roughness={0.95} />
      </mesh>
      <mesh position={[0, 0.7, 1.11]}>
        <boxGeometry args={[0.9, 1.0, 0.04]} />
        <meshStandardMaterial color="#2b1f14" emissive="#ff7a2e" emissiveIntensity={0.5} />
      </mesh>
      {/* anvil out front */}
      <mesh position={[1.1, 0.3, 1.5]} castShadow>
        <boxGeometry args={[0.45, 0.22, 0.18]} />
        <meshStandardMaterial color="#5d646d" metalness={0.6} roughness={0.4} />
      </mesh>
      <mesh position={[1.1, 0.12, 1.5]}>
        <boxGeometry args={[0.2, 0.18, 0.16]} />
        <meshStandardMaterial color="#4c4038" roughness={0.9} />
      </mesh>
      <pointLight position={[0, 0.8, 1.4]} color="#ff8c42" intensity={1.5} distance={3.5} />
    </group>
  );
}

function Watchtower() {
  const [x, , z] = LANDMARKS.watchtower;
  return (
    <group position={[x, 0, z]}>
      <mesh position={[0, 2.1, 0]} castShadow receiveShadow>
        <cylinderGeometry args={[0.85, 1.05, 4.2, 8]} />
        <meshStandardMaterial color="#8b8078" roughness={0.95} flatShading />
      </mesh>
      {/* platform */}
      <mesh position={[0, 4.3, 0]} castShadow>
        <cylinderGeometry args={[1.15, 1.15, 0.2, 8]} />
        <meshStandardMaterial color="#6b5a40" roughness={0.9} />
      </mesh>
      <mesh position={[0, 5.0, 0]} castShadow>
        <coneGeometry args={[1.1, 1.1, 8]} />
        <meshStandardMaterial color="#556042" roughness={0.85} flatShading />
      </mesh>
      {/* brazier glow at top */}
      <pointLight position={[0, 4.6, 0]} color="#ffb84d" intensity={1.2} distance={4} />
      <mesh position={[0, 1.0, 1.06]}>
        <boxGeometry args={[0.4, 0.7, 0.05]} />
        <meshStandardMaterial color="#3a2a18" roughness={0.9} />
      </mesh>
    </group>
  );
}

function Roads() {
  return (
    <group>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.005, 0]} receiveShadow>
        <planeGeometry args={[2.6, TOWN_RADIUS * 2 + 8]} />
        <meshStandardMaterial color="#847763" roughness={1} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, Math.PI / 2]} position={[0, 0.005, 0]} receiveShadow>
        <planeGeometry args={[2.6, TOWN_RADIUS * 2 + 8]} />
        <meshStandardMaterial color="#847763" roughness={1} />
      </mesh>
    </group>
  );
}

/** Wooden palisade around the village, with gaps where the roads pass through. */
function Fence() {
  const { posts, rails } = useMemo(() => {
    const radius = TOWN_RADIUS + 0.8;
    const count = 72;
    const gapHalf = 2.4 / radius; // angular half-width of each road gate

    const slots: { x: number; z: number; kept: boolean }[] = [];
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      const m = a % (Math.PI / 2);
      const distToRoadAxis = Math.min(m, Math.PI / 2 - m);
      slots.push({
        x: Math.cos(a) * radius,
        z: Math.sin(a) * radius,
        kept: distToRoadAxis > gapHalf,
      });
    }

    const posts = slots.filter((s) => s.kept);
    const rails: { x: number; z: number; length: number; angle: number }[] = [];
    for (let i = 0; i < count; i++) {
      const a = slots[i];
      const b = slots[(i + 1) % count];
      if (!a.kept || !b.kept) continue;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      rails.push({
        x: (a.x + b.x) / 2,
        z: (a.z + b.z) / 2,
        length: Math.hypot(dx, dz),
        angle: Math.atan2(dx, dz),
      });
    }
    return { posts, rails };
  }, []);

  return (
    <group>
      {posts.map((p, i) => (
        <mesh key={`p${i}`} position={[p.x, 0.55, p.z]} castShadow>
          <boxGeometry args={[0.12, 1.1, 0.12]} />
          <meshStandardMaterial color={TIMBER} roughness={0.9} />
        </mesh>
      ))}
      {rails.map((r, i) => (
        <group key={`r${i}`} position={[r.x, 0, r.z]} rotation={[0, r.angle, 0]}>
          <mesh position={[0, 0.42, 0]} castShadow>
            <boxGeometry args={[0.05, 0.09, r.length]} />
            <meshStandardMaterial color="#5b4228" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.82, 0]} castShadow>
            <boxGeometry args={[0.05, 0.09, r.length]} />
            <meshStandardMaterial color="#5b4228" roughness={0.9} />
          </mesh>
        </group>
      ))}
    </group>
  );
}

const ROAD_END = TOWN_RADIUS + 4;

/** Fully paved plaza + roads: one instanced mesh of jittered stones over a mortar base. */
function Cobblestones() {
  const ref = useRef<InstancedMesh>(null);

  const stones = useMemo(() => {
    const out: { x: number; z: number; r: number; rot: number; grey: number }[] = [];
    const step = 0.4;
    const add = (x: number, z: number) => {
      out.push({
        x: x + (Math.random() - 0.5) * 0.12,
        z: z + (Math.random() - 0.5) * 0.12,
        r: 0.16 + Math.random() * 0.07,
        rot: Math.random() * Math.PI,
        grey: (122 + Math.floor(Math.random() * 46)) / 255,
      });
    };
    for (let x = -ROAD_END; x <= ROAD_END; x += step) {
      for (let z = -ROAD_END; z <= ROAD_END; z += step) {
        const inPlaza = Math.hypot(x, z) <= 4.4;
        const onRoad = Math.abs(x) <= 1.2 || Math.abs(z) <= 1.2;
        if (inPlaza || onRoad) add(x, z);
      }
    }
    return out;
  }, []);

  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    const dummy = new Object3D();
    const color = new Color();
    stones.forEach((s, i) => {
      dummy.position.set(s.x, 0.02, s.z);
      dummy.rotation.set(0, s.rot, 0);
      dummy.scale.set(s.r, 0.025, s.r);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      color.setRGB(s.grey, s.grey - 0.03, s.grey - 0.07);
      mesh.setColorAt(i, color);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }, [stones]);

  return (
    <instancedMesh ref={ref} args={[undefined, undefined, stones.length]} receiveShadow>
      <cylinderGeometry args={[1, 1, 1, 7]} />
      <meshStandardMaterial roughness={1} />
    </instancedMesh>
  );
}

const LAMP_POSITIONS: [number, number, number][] = [
  [3.3, 0, 3.3],
  [-3.3, 0, 3.3],
  [3.3, 0, -3.3],
  [-3.3, 0, -3.3],
];

const BARREL_POSITIONS: [number, number, number][] = [
  [6.2, 0, 6.6],
  [6.7, 0, 6.0],
  [5.6, 0, -6.2],
  [4.0, 0, -5.3],
];

export function Buildings() {
  const { cottages, trees, flowers } = useMemo(() => generateVillage(12, 3.2), []);

  return (
    <group>
      <Roads />
      <Cobblestones />
      <Fence />
      <Well />
      <Church />
      <TownHall />
      <Library />
      <Forge />
      <Watchtower />
      {LAMP_POSITIONS.map((p, i) => (
        <LampPost key={`l${i}`} position={p} />
      ))}
      <MarketStall position={[4.7, 0, -4.7]} rotationY={Math.PI / 4} canopyColor="#b0413e" />
      <MarketStall position={[-4.9, 0, -4.3]} rotationY={-Math.PI / 3.2} canopyColor="#3f6d4e" />
      {BARREL_POSITIONS.map((p, i) => (
        <Barrel key={`b${i}`} position={p} />
      ))}
      {flowers.map((f, i) => (
        <Flower key={`f${i}`} {...f} />
      ))}
      {cottages.map((c, i) => (
        <Cottage key={`c${i}`} {...c} />
      ))}
      {trees.map((t, i) => (
        <Tree key={`t${i}`} {...t} />
      ))}
    </group>
  );
}
