import { useLayoutEffect, useRef } from 'react';

export function ComposerImage({ file, remove, index }: { file: File; remove: () => void; index: number }) {
  const preview = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const image = preview.current;
    if (image === null) return;
    const url = URL.createObjectURL(file);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return <li className="composer-image">
    <img ref={preview} alt={`貼り付けた画像 ${index}`} />
    <button type="button" aria-label={`画像 ${index} を外す`} onClick={remove}>×</button>
  </li>;
}
