import { useEffect, useState } from "react";

/**
 * An object URL for `blob` while the component is mounted, revoked when it unmounts or the
 * blob changes. The URL is `blob:`, which the desktop CSP (`img-src 'self' data: blob:`) and
 * the web CSP allow, and it names bytes already on this device: nothing is fetched.
 */
export function useObjectUrl(blob: Blob | undefined): string | undefined {
  const [url, setUrl] = useState<{ blob: Blob; url: string }>();
  useEffect(() => {
    if (!blob) return;
    const next = URL.createObjectURL(blob);
    setUrl({ blob, url: next });
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  // Never the URL of a blob shown before.
  return url && url.blob === blob ? url.url : undefined;
}
