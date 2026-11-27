import React, { useEffect, useRef, useState } from 'react';
import { ResponsiveContainer } from 'recharts';

interface MeasuredChartContainerProps {
  className?: string;
  children: React.ReactNode;
}

export const MeasuredChartContainer: React.FC<MeasuredChartContainerProps> = ({
  className = 'h-64 w-full',
  children,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;

    const updateSize = (rawWidth: number, rawHeight: number) => {
      const nextWidth = Math.floor(rawWidth);
      const nextHeight = Math.floor(rawHeight);
      setSize((prev) =>
        prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight },
      );
    };

    const rect = node.getBoundingClientRect();
    updateSize(rect.width, rect.height);

    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateSize(entry.contentRect.width, entry.contentRect.height);
    });

    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  return (
    <div ref={containerRef} className={`${className} min-w-0 min-h-0`}>
      {size.width > 0 && size.height > 0 ? (
        <ResponsiveContainer
          width={size.width}
          height={size.height}
          initialDimension={{ width: size.width, height: size.height }}
        >
          {children}
        </ResponsiveContainer>
      ) : (
        <div className="h-full w-full rounded-lg bg-slate-50/60" aria-hidden="true" />
      )}
    </div>
  );
};
