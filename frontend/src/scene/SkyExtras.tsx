import { useMemo, useRef } from "react";
import { useFrame } from "@react-three/fiber";
import type { Group } from "three";

interface CloudSpec {
  position: [number, number, number];
  scale: number;
  speed: number;
  puffs: { offset: [number, number, number]; radius: number }[];
}

const DRIFT_WRAP = 70;

function makeClouds(count: number): CloudSpec[] {
  const clouds: CloudSpec[] = [];
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const r = 18 + Math.random() * 38;
    const puffCount = 3 + Math.floor(Math.random() * 3);
    const puffs = [];
    for (let j = 0; j < puffCount; j++) {
      puffs.push({
        offset: [
          (j - puffCount / 2) * (1.2 + Math.random() * 0.7),
          (Math.random() - 0.5) * 0.5,
          (Math.random() - 0.5) * 1.6,
        ] as [number, number, number],
        radius: 1.1 + Math.random() * 1.1,
      });
    }
    clouds.push({
      position: [Math.cos(angle) * r, 11 + Math.random() * 8, Math.sin(angle) * r],
      scale: 0.8 + Math.random() * 1.3,
      speed: 0.25 + Math.random() * 0.4,
      puffs,
    });
  }
  return clouds;
}

function Cloud({ cloud }: { cloud: CloudSpec }) {
  const ref = useRef<Group>(null);

  useFrame((_, delta) => {
    if (!ref.current) return;
    ref.current.position.x += cloud.speed * delta;
    if (ref.current.position.x > DRIFT_WRAP) ref.current.position.x = -DRIFT_WRAP;
  });

  return (
    <group ref={ref} position={cloud.position} scale={cloud.scale}>
      {cloud.puffs.map((p, i) => (
        <mesh key={i} position={p.offset} scale={[1.4, 0.55, 1]}>
          <sphereGeometry args={[p.radius, 7, 6]} />
          <meshStandardMaterial color="#fff4e2" roughness={1} flatShading />
        </mesh>
      ))}
    </group>
  );
}

function Bird({ phase, radius, height }: { phase: number; radius: number; height: number }) {
  const ref = useRef<Group>(null);

  useFrame((state) => {
    if (!ref.current) return;
    const t = state.clock.elapsedTime * 0.18 + phase;
    ref.current.position.set(
      Math.cos(t) * radius,
      height + Math.sin(t * 3) * 0.6,
      Math.sin(t) * radius
    );
    // face along direction of travel (tangent)
    ref.current.rotation.y = -t - Math.PI / 2;
    // lazy wing tilt
    ref.current.rotation.z = Math.sin(state.clock.elapsedTime * 6 + phase) * 0.35;
  });

  return (
    <group ref={ref}>
      <mesh rotation={[0, 0, 0.4]} position={[-0.22, 0, 0]}>
        <boxGeometry args={[0.45, 0.03, 0.1]} />
        <meshStandardMaterial color="#3a3630" roughness={0.9} />
      </mesh>
      <mesh rotation={[0, 0, -0.4]} position={[0.22, 0, 0]}>
        <boxGeometry args={[0.45, 0.03, 0.1]} />
        <meshStandardMaterial color="#3a3630" roughness={0.9} />
      </mesh>
    </group>
  );
}

export function SkyExtras() {
  const clouds = useMemo(() => makeClouds(9), []);

  return (
    <group>
      {clouds.map((cloud, i) => (
        <Cloud key={i} cloud={cloud} />
      ))}
      <Bird phase={0} radius={11} height={9.5} />
      <Bird phase={0.5} radius={12.5} height={10.5} />
      <Bird phase={1.1} radius={10} height={11.2} />
    </group>
  );
}
