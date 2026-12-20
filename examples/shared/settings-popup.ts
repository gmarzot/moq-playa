/**
 * The gear popup the G5 pages share: quick choices first, connection fields,
 * an Advanced section, and Cancel and Apply. Edits wait for Apply (or Enter in
 * a field); Ctrl/⌘ with it asks for a new session whatever changed. Cancel, Esc
 * and a click outside drop them: the fields refill from the page's settings on
 * the next open.
 */

/** What Apply would do with the edits in the popup now. */
export type PendingChange = 'none' | 'live' | 'reload';

type Handler = (e: Event) => void;

/** The slice of an element the popup touches. */
export interface PopupElement {
  hidden: boolean;
  contains(node: unknown): boolean;
  addEventListener(type: string, fn: Handler): void;
}

export interface PopupButton extends PopupElement {
  textContent: string | null;
  disabled?: boolean;
  setAttribute(name: string, value: string): void;
}

export interface PopupDetails {
  open: boolean;
  addEventListener(type: string, fn: Handler): void;
}

export interface SettingsPopupOptions {
  button: PopupButton;
  popup: PopupElement;
  applyButton: PopupButton;
  cancelButton?: PopupElement;
  /** Advanced section; its open state is remembered per tab under `storageKey`. */
  advanced?: PopupDetails;
  storageKey: string;
  pending: () => PendingChange;
  /** Apply's label when the edits need a new session or broadcast. */
  reloadLabel?: string;
  /** Before the popup shows: fill the fields from the page's current settings. */
  onOpen?: () => void;
  /** `forceReload`: Ctrl/⌘ was held. */
  onApply: (forceReload: boolean) => void;
}

export interface SettingsPopup {
  readonly isOpen: boolean;
  open(): void;
  close(): void;
  /** Re-reads `pending()` for Apply's state and label. */
  refresh(): void;
}

export interface PopupDocument {
  addEventListener(type: string, fn: Handler): void;
}

/** This tab's remembered open state for `key`, or null when it has none. */
export function rememberedOpen(key: string, storage: Storage | null = sessionStorageOrNull()): boolean | null {
  try {
    const stored = storage?.getItem(key);
    return stored === '1' ? true : stored === '0' ? false : null;
  } catch { return null; }
}

/** Stores this tab's open state for `key`, read back by `rememberedOpen`. */
export function storeOpen(key: string, open: boolean, storage: Storage | null = sessionStorageOrNull()): void {
  try { storage?.setItem(key, open ? '1' : '0'); } catch { /* storage unavailable */ }
}

/** Keeps a <details> open or closed across this tab's reloads. */
export function rememberOpen(details: PopupDetails, key: string, storage: Storage | null = sessionStorageOrNull()): void {
  const stored = rememberedOpen(key, storage);
  if (stored !== null) details.open = stored;
  details.addEventListener('toggle', () => storeOpen(key, details.open, storage));
}

export function attachSettingsPopup(
  o: SettingsPopupOptions,
  doc: PopupDocument = document,
  storage: Storage | null = sessionStorageOrNull(),
): SettingsPopup {
  const applyLabel = o.applyButton.textContent ?? 'Apply';
  if (o.advanced) rememberOpen(o.advanced, `${o.storageKey}:advanced`, storage);

  o.applyButton.hidden = false;
  if (o.cancelButton) o.cancelButton.hidden = false;
  // Apply greys out until something changed.
  const refresh = (): void => {
    const pending = o.pending();
    o.applyButton.disabled = pending === 'none';
    o.applyButton.textContent = pending === 'reload' && o.reloadLabel ? o.reloadLabel : applyLabel;
  };
  const setOpen = (open: boolean): void => {
    if (open) o.onOpen?.();
    o.popup.hidden = !open;
    o.button.setAttribute('aria-expanded', String(open));
    if (open) {
      refresh();
      fitViewport(o.popup);
    }
  };
  const popup: SettingsPopup = {
    get isOpen() { return !o.popup.hidden; },
    open: () => setOpen(true),
    close: () => setOpen(false),
    refresh,
  };

  o.button.addEventListener('click', () => setOpen(o.popup.hidden));
  o.advanced?.addEventListener('toggle', () => { if (popup.isOpen) fitViewport(o.popup); });
  if (typeof window !== 'undefined') window.addEventListener('resize', () => { if (popup.isOpen) fitViewport(o.popup); });
  o.cancelButton?.addEventListener('click', () => setOpen(false));
  o.applyButton.addEventListener('click', (e) => {
    const m = e as MouseEvent;
    o.onApply(m.ctrlKey === true || m.metaKey === true);
  });
  o.popup.addEventListener('input', refresh);
  o.popup.addEventListener('change', refresh);
  // Pickers and buttons that set a field from code fire no input event.
  o.popup.addEventListener('click', refresh);
  o.popup.addEventListener('keydown', (e) => {
    const k = e as KeyboardEvent;
    if (k.key !== 'Enter' || k.isComposing) return;
    const tag = (k.target as { tagName?: string } | null)?.tagName;
    if (tag !== 'INPUT' && tag !== 'SELECT') return;
    k.preventDefault();
    o.onApply(k.ctrlKey === true || k.metaKey === true);
  });
  doc.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Escape' && popup.isOpen) setOpen(false);
  });
  doc.addEventListener('click', (e) => {
    if (!popup.isOpen) return;
    const t = e.target;
    if (!o.popup.contains(t) && !o.button.contains(t)) setOpen(false);
  });
  return popup;
}

/**
 * Shortens the popup to the viewport. Upward it must fit, since the page cannot
 * scroll above its top; downward a page too short for 160 px scrolls to it instead.
 */
function fitViewport(popup: PopupElement): void {
  const el = popup as unknown as HTMLElement;
  if (typeof el.getBoundingClientRect !== 'function' || !el.style || typeof window === 'undefined') return;
  el.style.maxHeight = '';
  const r = el.getBoundingClientRect();
  const margin = 8;
  const below = window.innerHeight - margin - r.top;
  if (r.top < margin) el.style.maxHeight = `${Math.max(0, r.height - (margin - r.top))}px`;
  else if (r.bottom > window.innerHeight - margin && below >= 160) el.style.maxHeight = `${below}px`;
}

function sessionStorageOrNull(): Storage | null {
  try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; }
}
