import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { state } from '../../core/state.ts';

const minimumWidth = 96;
const maximumWidth = 1600;
const keyboardStep = 16;
const prefix = 'cbd:column-widths:v1:';

interface Column { key: string; label: string; }
interface Drag {
  pointer: number;
  start: number;
  initial: number[];
  previous: number[] | null;
}

function readWidths(key: string, count: number): number[] | null {
  if (!key) return null;
  try {
    const widths = JSON.parse(localStorage.getItem(key) || 'null');
    return Array.isArray(widths) && widths.length === count &&
      widths.every(width => Number.isFinite(width) && width > 0 && width <= 16000) ? widths : null;
  } catch { return null; }
}

function saveWidths(key: string, widths: number[] | null) {
  if (!key) return;
  try {
    if (widths) localStorage.setItem(key, JSON.stringify(widths));
    else localStorage.removeItem(key);
  } catch { /* Keep in-view resizing available when browser storage is restricted. */ }
}

export function useTableColumnWidths(root: RefObject<HTMLDivElement>, pageKey: string, columns?: Column[]) {
  const user = state.identity?.user.id;
  const page = location.hash.slice(1).split(/[/?]/, 1)[0] || 'home';
  const key = user && columns?.length > 1 ? prefix + JSON.stringify([user, page, pageKey, columns.map(column => column.key)]) : '';
  const count = columns?.length || 0;
  const [widths, setWidths] = useState(() => readWidths(key, count));
  const current = useRef(widths);
  const drag = useRef<Drag | null>(null);
  const change = (next: number[] | null) => {
    current.current = next;
    setWidths(next);
  };
  useLayoutEffect(() => {
    drag.current = null;
    change(readWidths(key, count));
  }, [key, count]);

  const measure = () => Array.from(root.current?.querySelector<HTMLTableElement>('table.data-table')?.tHead?.rows[0]?.cells || [],
    cell => Math.round(cell.getBoundingClientRect().width));
  const adjust = (initial: number[], index: number, delta: number) => {
    const width = initial[index];
    return Math.min(Math.max(maximumWidth, width), Math.max(Math.min(minimumWidth, width), Math.round(width + delta)));
  };
  const reset = () => {
    drag.current = null;
    change(null);
    saveWidths(key, null);
  };
  const endDrag = (event: PointerEvent<HTMLSpanElement>, cancelled: boolean) => {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    drag.current = null;
    if (cancelled) change(active.previous);
    else if (current.current !== active.previous) saveWidths(key, current.current);
  };

  const handle = (label: string, index: number) => count > 1 && <span className="column-resize-handle" role="separator"
    tabIndex={0} aria-label={'Resize ' + label + ' column'} aria-orientation="vertical"
    aria-valuemin={Math.min(minimumWidth, widths?.[index] ?? minimumWidth)}
    aria-valuemax={Math.max(maximumWidth, widths?.[index] ?? maximumWidth)} aria-valuenow={widths?.[index]}
    title="Drag to resize. Use the Left and Right arrow keys to adjust or Home to reset the table."
    onFocus={event => {
      const width = current.current?.[index] ?? measure()[index];
      if (width) {
        event.currentTarget.setAttribute('aria-valuenow', String(width));
        event.currentTarget.setAttribute('aria-valuemin', String(Math.min(minimumWidth, width)));
        event.currentTarget.setAttribute('aria-valuemax', String(Math.max(maximumWidth, width)));
      }
    }}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      const initial = current.current ?? measure();
      if (initial.length !== count || initial.some(width => width <= 0)) return;
      event.preventDefault();
      event.currentTarget.focus({preventScroll: true});
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = {pointer: event.pointerId, start: event.clientX, initial, previous: current.current};
    }}
    onPointerMove={event => {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      const width = adjust(active.initial, index, event.clientX - active.start);
      if (width === active.initial[index]) {
        if (current.current !== active.previous) change(active.previous);
      } else if (width !== current.current?.[index]) {
        change(active.initial.map((previous, position) => position === index ? width : previous));
      }
    }}
    onPointerUp={event => endDrag(event, false)}
    onPointerCancel={event => endDrag(event, true)}
    onLostPointerCapture={event => endDrag(event, true)}
    onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Home') { reset(); return; }
      const initial = current.current ?? measure();
      if (initial.length !== count || initial.some(width => width <= 0)) return;
      const width = adjust(initial, index, event.key === 'ArrowRight' ? keyboardStep : -keyboardStep);
      if (width === initial[index]) return;
      const next = initial.map((previous, position) => position === index ? width : previous);
      change(next);
      saveWidths(key, next);
    }} />;

  return {widths, handle, reset};
}
