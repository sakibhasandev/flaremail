import { useEffect, useRef, useState } from "react";

/**
 * The value, once it has stopped changing for `ms`: for checks the server makes as someone types.
 * Values compare by their JSON, so an object made afresh on each render settles too.
 */
export function useDebounced<T>(value: T, ms = 400): T {
  const [v, setV] = useState(value);
  const latest = useRef(value);
  latest.current = value;
  const key = JSON.stringify(value);
  useEffect(() => {
    const t = setTimeout(() => setV(latest.current), ms);
    return () => clearTimeout(t);
  }, [key, ms]);
  return v;
}
