import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { safeLocalStorage } from '../../utils/safeStorage';

export function useDrawerResize(canvasRef: RefObject<HTMLDivElement | null>) {
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    try {
      const saved = Number(safeLocalStorage()?.getItem('om.pa.drawerWidth'));
      if (Number.isFinite(saved) && saved >= 320 && saved <= 640) return Math.round(saved);
    } catch {
      // fail-open: fall back to the default drawer width when storage reads fail.
    }
    return 380;
  });

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  const clampDrawerWidth = useCallback((raw: number) => {
    const containerW = canvasRef.current?.clientWidth || 1200;
    const maxW = Math.min(640, Math.max(360, Math.floor(containerW * 0.56)));
    return Math.max(320, Math.min(maxW, Math.round(raw)));
  }, [canvasRef]);

  const persistDrawerWidth = useCallback((nextWidth: number) => {
    try {
      safeLocalStorage()?.setItem('om.pa.drawerWidth', String(nextWidth));
    } catch {
      // fail-open: drawer width persistence is non-critical in restricted storage modes.
    }
  }, []);

  const handleDrawerResizeStart = useCallback((e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    const canvasEl = canvasRef.current;
    const resizerEl = e.currentTarget;
    const startX = e.clientX;
    const startWidth = drawerWidth;
    // Measure container width once per drag to avoid layout thrashing on every pointermove.
    const containerW = canvasEl?.clientWidth || 1200;
    const maxW = Math.min(640, Math.max(360, Math.floor(containerW * 0.56)));
    let latestWidth = startWidth;
    let rafId = 0;

    if (canvasEl) canvasEl.dataset.resizing = 'true';
    resizerEl.dataset.resizing = 'true';
    try {
      resizerEl.setPointerCapture?.(e.pointerId);
    } catch {
      // fail-open: synthetic pointer events without an active pointer ID still drag via window listeners.
    }

    const applyWidth = () => {
      rafId = 0;
      if (canvasEl) {
        canvasEl.style.setProperty('--om-pa-drawer-width', `${latestWidth}px`);
      }
      resizerEl.setAttribute('aria-valuenow', String(latestWidth));
    };

    const onMove = (ev: globalThis.PointerEvent) => {
      const next = Math.max(320, Math.min(maxW, Math.round(startWidth + (startX - ev.clientX))));
      if (next === latestWidth) return;
      latestWidth = next;
      if (!rafId) {
        rafId = window.requestAnimationFrame(applyWidth);
      }
    };

    const finish = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (canvasEl) {
        canvasEl.style.setProperty('--om-pa-drawer-width', `${latestWidth}px`);
        delete canvasEl.dataset.resizing;
      }
      delete resizerEl.dataset.resizing;
      resizerEl.setAttribute('aria-valuenow', String(latestWidth));
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (dragCleanupRef.current === finish) {
        dragCleanupRef.current = null;
      }
      if (latestWidth !== startWidth) {
        setDrawerWidth(latestWidth);
        persistDrawerWidth(latestWidth);
      }
    };

    dragCleanupRef.current = finish;
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  }, [canvasRef, drawerWidth, persistDrawerWidth]);

  const handleDrawerResizeReset = useCallback(() => {
    const reset = clampDrawerWidth(380);
    setDrawerWidth(reset);
    persistDrawerWidth(reset);
  }, [clampDrawerWidth, persistDrawerWidth]);

  const handleDrawerResizeKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = clampDrawerWidth(drawerWidth + 24);
      setDrawerWidth(next);
      persistDrawerWidth(next);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = clampDrawerWidth(drawerWidth - 24);
      setDrawerWidth(next);
      persistDrawerWidth(next);
    } else if (e.key === 'Home') {
      e.preventDefault();
      handleDrawerResizeReset();
    }
  }, [clampDrawerWidth, drawerWidth, handleDrawerResizeReset, persistDrawerWidth]);

  return {
    drawerWidth,
    handleDrawerResizeStart,
    handleDrawerResizeReset,
    handleDrawerResizeKeyDown,
  };
}
