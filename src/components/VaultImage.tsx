import { useEffect, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { isIdbImageUrl, resolveVaultImageUrl } from '../utils/localImageVault';

interface VaultImageProps {
  src: string;
  alt: string;
  className?: string;
  fallbackClassName?: string;
  fallbackLabel?: string;
}

export function VaultImage({
  src,
  alt,
  className = '',
  fallbackClassName = 'w-full h-24 flex flex-col items-center justify-center gap-1 px-2 text-center bg-[#101521] text-[#A99F8C]',
  fallbackLabel = 'No disponible',
}: VaultImageProps) {
  const needsVault = isIdbImageUrl(src);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(needsVault ? null : src);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!isIdbImageUrl(src)) {
      setResolvedSrc(src);
      return;
    }

    let cancelled = false;
    void resolveVaultImageUrl(src).then((objUrl) => {
      if (cancelled) return;
      if (!objUrl) {
        setFailed(true);
      } else {
        setResolvedSrc(objUrl);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [src]);

  if (failed) {
    return (
      <div className={fallbackClassName}>
        <ImageIcon className="w-5 h-5 text-[#C8A253]" />
        <span className="text-[11px] font-mono leading-tight truncate max-w-full">
          {fallbackLabel}
        </span>
      </div>
    );
  }

  if (!resolvedSrc) {
    return (
      <div className={fallbackClassName} aria-busy="true">
        <ImageIcon className="w-4 h-4 text-[#C8A253]/70 animate-pulse" />
      </div>
    );
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={className}
    />
  );
}
