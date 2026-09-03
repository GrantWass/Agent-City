import { useCallback, useEffect, useState, type DependencyList } from "react";

export function useResource<T>(load: () => Promise<T>, dependencies: DependencyList = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const refresh = useCallback(() => {
    setError("");
    void load().then(setData).catch((reason) => setError((reason as Error).message));
  // The caller explicitly defines when its loader changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, dependencies);
  useEffect(refresh, [refresh]);
  return { data, setData, error, refresh };
}
