import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface RunningAppInfo {
  pid: number;
  name: string;
  bundle?: string;
}

export interface ElementBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CaptureMetadata {
  windowOrigin?: { x: number; y: number };
  windowBounds?: ElementBounds;
  scale: number;
  displayScale?: number;
  imageWidth?: number;
  imageHeight?: number;
  coordinateSpace: 'screen_points';
}

export interface StableSnapshotElement {
  ref: string;
  stableId: string;
  rawRef?: string;
  snapshotId?: string;
  role: string;
  name: string;
  description?: string;
  value?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  bounds?: ElementBounds;
  center?: { x: number; y: number };
  availableActions?: string[];
  fingerprint: string;
}

export interface EnrichedSnapshot {
  tree: unknown;
  elements: StableSnapshotElement[];
  elementCount: number;
  treeHash: string;
  captureMetadata: CaptureMetadata;
}

export function normalizeBounds(raw: unknown): ElementBounds | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const x = typeof obj.x === 'number' ? obj.x : undefined;
  const y = typeof obj.y === 'number' ? obj.y : undefined;
  const w =
    typeof obj.w === 'number' ? obj.w : typeof obj.width === 'number' ? obj.width : undefined;
  const h =
    typeof obj.h === 'number' ? obj.h : typeof obj.height === 'number' ? obj.height : undefined;
  if (x === undefined || y === undefined || w === undefined || h === undefined) return undefined;
  return {
    x: Math.round(x),
    y: Math.round(y),
    w: Math.round(w),
    h: Math.round(h),
  };
}

export function extractRunningApps(raw: Record<string, unknown>): RunningAppInfo[] {
  const list = Array.isArray(raw.apps) ? raw.apps : [];
  const out: RunningAppInfo[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const pid = typeof obj.pid === 'number' ? obj.pid : Number(obj.pid);
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const bundle =
      typeof obj.bundle === 'string'
        ? obj.bundle.trim()
        : typeof obj.bundle_id === 'string'
          ? obj.bundle_id.trim()
          : undefined;
    if (Number.isFinite(pid) && pid > 0 && (name || bundle)) {
      out.push({ pid, name, ...(bundle ? { bundle } : {}) });
    }
  }
  return out;
}

function stripAppSuffix(value: string) {
  return value
    .trim()
    .replace(/\.(app|exe)$/i, '')
    .toLowerCase();
}

export function matchRunningApp(
  apps: RunningAppInfo[],
  target: { app?: string; bundle?: string; pid?: number },
): RunningAppInfo | undefined {
  if (target.pid !== undefined) {
    return apps.find((a) => a.pid === target.pid);
  }
  if (target.bundle) {
    const cleanBundle = target.bundle.trim().toLowerCase();
    const byBundle = apps.find((a) => a.bundle?.toLowerCase() === cleanBundle);
    if (byBundle) return byBundle;
  }
  if (target.app) {
    const raw = target.app.trim().toLowerCase();
    const stripped = stripAppSuffix(target.app);
    const exactName = apps.find(
      (a) => a.name.toLowerCase() === raw || stripAppSuffix(a.name) === stripped,
    );
    if (exactName) return exactName;
    const exactBundle = apps.find((a) => a.bundle?.toLowerCase() === raw);
    if (exactBundle) return exactBundle;
    const bundleTail = apps.find((a) => {
      if (!a.bundle) return false;
      const tail = a.bundle.split('.').pop()?.toLowerCase();
      return Boolean(tail && tail === stripped);
    });
    if (bundleTail) return bundleTail;
  }
  return undefined;
}

export interface SnapshotRefRegistry {
  enrich(appKey: string, rawData: Record<string, unknown>): EnrichedSnapshot;
  resolveRef(appKey: string | undefined, refOrStableId: string): StableSnapshotElement | undefined;
  isCurrent(element: StableSnapshotElement): boolean;
}

export function createSnapshotRefRegistry(): SnapshotRefRegistry {
  const buckets = new Map<
    string,
    {
      nextNum: number;
      latestSnapshotId?: string;
      stableToRef: Map<string, string>;
      byRef: Map<string, StableSnapshotElement>;
      byStableId: Map<string, StableSnapshotElement>;
      byRawRef: Map<string, StableSnapshotElement>;
    }
  >();

  function getBucket(appKey: string) {
    const key = appKey.trim().toLowerCase() || 'default';
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        nextNum: 1,
        stableToRef: new Map(),
        byRef: new Map(),
        byStableId: new Map(),
        byRawRef: new Map(),
      };
      buckets.set(key, bucket);
    }
    return bucket;
  }

  function enrich(appKey: string, rawData: Record<string, unknown>): EnrichedSnapshot {
    const bucket = getBucket(appKey);
    const elements: StableSnapshotElement[] = [];
    const seenKeys = new Map<string, number>();

    const walk = (node: unknown, pathKey: string): unknown => {
      if (!node || typeof node !== 'object') return node;
      if (Array.isArray(node)) {
        return node.map((child, idx) => walk(child, `${pathKey}/${idx}`));
      }
      const obj = node as Record<string, unknown>;
      const role = typeof obj.role === 'string' ? obj.role : '';
      const name = typeof obj.name === 'string' ? obj.name : '';
      const description = typeof obj.description === 'string' ? obj.description : '';
      const value =
        typeof obj.value === 'string' || typeof obj.value === 'number'
          ? String(obj.value)
          : undefined;
      const identifier =
        typeof obj.identifier === 'string'
          ? obj.identifier
          : typeof obj.id === 'string'
            ? obj.id
            : '';
      const rawRef =
        typeof obj.ref_id === 'string'
          ? obj.ref_id
          : typeof obj.ref === 'string'
            ? obj.ref
            : undefined;
      const bounds = normalizeBounds(obj.bounds ?? obj.frame ?? obj.rect);
      const snapshotId = rawRef ? rawRef.split(':')[0] : undefined;
      if (snapshotId) bucket.latestSnapshotId = snapshotId;
      const center = bounds
        ? {
            x: Math.round(bounds.x + bounds.w / 2),
            y: Math.round(bounds.y + bounds.h / 2),
          }
        : undefined;
      const availableActions = Array.isArray(obj.available_actions)
        ? obj.available_actions.filter((a): a is string => typeof a === 'string')
        : undefined;

      const enrichedNode: Record<string, unknown> = { ...obj };
      if (bounds) {
        enrichedNode.bounds = bounds;
        enrichedNode.x = bounds.x;
        enrichedNode.y = bounds.y;
        enrichedNode.w = bounds.w;
        enrichedNode.h = bounds.h;
        enrichedNode.center = center;
      }

      if (rawRef || role) {
        const semanticBase = identifier
          ? `${role}|id:${identifier}`
          : name || description
            ? `${role}|n:${name}|d:${description}`
            : `${role}|p:${pathKey}`;
        const ord = (seenKeys.get(semanticBase) ?? 0) + 1;
        seenKeys.set(semanticBase, ord);
        const stableId = `el_${createHash('sha1')
          .update(`${appKey}|${semanticBase}|#${ord}`)
          .digest('hex')
          .slice(0, 10)}`;
        let stableRef = bucket.stableToRef.get(stableId);
        if (!stableRef) {
          stableRef = `@s${bucket.nextNum}`;
          bucket.nextNum += 1;
          bucket.stableToRef.set(stableId, stableRef);
        }
        const fingerprint = createHash('sha1')
          .update(
            JSON.stringify({
              role,
              name,
              description,
              value,
              bounds,
            }),
          )
          .digest('hex')
          .slice(0, 12);

        const entry: StableSnapshotElement = {
          ref: stableRef,
          stableId,
          ...(rawRef ? { rawRef } : {}),
          ...(snapshotId ? { snapshotId } : {}),
          role,
          name,
          ...(description ? { description } : {}),
          ...(value !== undefined ? { value } : {}),
          ...(bounds ? { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h, bounds } : {}),
          ...(center ? { center } : {}),
          ...(availableActions?.length ? { availableActions } : {}),
          fingerprint,
        };
        enrichedNode.ref = stableRef;
        enrichedNode.stableId = stableId;
        if (rawRef) enrichedNode.rawRef = rawRef;
        if (rawRef || bounds) {
          elements.push(entry);
          bucket.byRef.set(stableRef, entry);
          bucket.byStableId.set(stableId, entry);
          if (rawRef) bucket.byRawRef.set(rawRef, entry);
        }
      }

      if (Array.isArray(obj.children)) {
        enrichedNode.children = obj.children.map((child, idx) =>
          walk(child, `${pathKey}/${role || 'n'}:${idx}`),
        );
      }
      return enrichedNode;
    };

    const enrichedTree = walk(rawData.tree, 'root');
    const rawMeta =
      rawData.captureMetadata && typeof rawData.captureMetadata === 'object'
        ? (rawData.captureMetadata as Record<string, unknown>)
        : undefined;
    const rootBounds = normalizeBounds(
      (enrichedTree as Record<string, unknown> | undefined)?.bounds ?? rawMeta?.windowBounds,
    );
    const scale = typeof rawMeta?.scale === 'number' && rawMeta.scale > 0 ? rawMeta.scale : 1;
    const captureMetadata: CaptureMetadata = {
      ...(rootBounds
        ? {
            windowOrigin: { x: rootBounds.x, y: rootBounds.y },
            windowBounds: rootBounds,
          }
        : {}),
      scale,
      displayScale:
        typeof rawMeta?.displayScale === 'number' && rawMeta.displayScale > 0
          ? rawMeta.displayScale
          : scale,
      coordinateSpace: 'screen_points',
    };
    const treeHash = createHash('sha1')
      .update(elements.map((e) => `${e.stableId}:${e.fingerprint}`).join('|'))
      .digest('hex')
      .slice(0, 16);

    if (bucket.stableToRef.size > 4000) {
      const keep = new Set(elements.map((e) => e.stableId));
      for (const id of bucket.stableToRef.keys()) {
        if (!keep.has(id) && bucket.stableToRef.size > 2500) {
          bucket.stableToRef.delete(id);
        }
      }
    }

    return {
      tree: enrichedTree,
      elements,
      elementCount: elements.length,
      treeHash,
      captureMetadata,
    };
  }

  function resolveRef(
    appKey: string | undefined,
    refOrStableId: string,
  ): StableSnapshotElement | undefined {
    const clean = refOrStableId.trim();
    if (!clean) return undefined;
    const lookupIn = (bucket: {
      byRef: Map<string, StableSnapshotElement>;
      byStableId: Map<string, StableSnapshotElement>;
      byRawRef: Map<string, StableSnapshotElement>;
    }) => bucket.byRef.get(clean) ?? bucket.byStableId.get(clean) ?? bucket.byRawRef.get(clean);
    if (appKey) {
      const direct = buckets.get(appKey.trim().toLowerCase());
      if (direct) {
        const hit = lookupIn(direct);
        if (hit) return hit;
      }
    }
    for (const bucket of buckets.values()) {
      const hit = lookupIn(bucket);
      if (hit) return hit;
    }
    return undefined;
  }

  function isCurrent(element: StableSnapshotElement): boolean {
    for (const bucket of buckets.values()) {
      if (bucket.byStableId.get(element.stableId) === element) {
        return element.snapshotId === undefined || element.snapshotId === bucket.latestSnapshotId;
      }
    }
    return false;
  }

  return { enrich, resolveRef, isCurrent };
}

export function matchSnapshotElement(
  elements: StableSnapshotElement[],
  matcher: {
    ref?: string;
    stableId?: string;
    role?: string;
    label?: string;
    text?: string;
    contains?: string;
  },
): StableSnapshotElement | undefined {
  const roleFilter = matcher.role?.trim().toLowerCase();
  const labelFilter = (matcher.label ?? matcher.text ?? matcher.contains)?.trim().toLowerCase();
  const refFilter = matcher.ref?.trim();
  const stableFilter = matcher.stableId?.trim();
  return elements.find((el) => {
    if (stableFilter && el.stableId !== stableFilter) return false;
    if (refFilter && el.ref !== refFilter && el.rawRef !== refFilter && el.stableId !== refFilter)
      return false;
    if (roleFilter && el.role.toLowerCase() !== roleFilter) return false;
    if (labelFilter) {
      const hay = `${el.name} ${el.description ?? ''} ${el.value ?? ''}`.toLowerCase();
      if (!hay.includes(labelFilter)) return false;
    }
    return true;
  });
}

export type MacBatchInputAction =
  | { op: 'click'; x: number; y: number; clicks?: number; button?: 'left' | 'right' }
  | { op: 'move'; points: Array<{ x: number; y: number }>; durationMs?: number; steps?: number }
  | { op: 'scroll'; direction: string; amount: number; x?: number; y?: number }
  | { op: 'type'; text: string }
  | { op: 'key'; code: number; mods: string[] }
  | { op: 'sleep'; ms: number };

const jxaStrictBatchScript = [
  'ObjC.import("AppKit");',
  'ObjC.import("CoreGraphics");',
  'function ensureFrontmost(targetPid) {',
  '  if (!targetPid || targetPid <= 0) return null;',
  '  const running = $.NSRunningApplication.runningApplicationWithProcessIdentifier(targetPid);',
  '  if (!running || running.isNil() || running.isTerminated) {',
  '    throw new Error("APP_NOT_FOUND: Target process " + targetPid + " is not running.");',
  '  }',
  '  const ws = $.NSWorkspace.sharedWorkspace;',
  '  const lockProbe = ws.frontmostApplication;',
  '  if (lockProbe && !lockProbe.isNil() && ObjC.unwrap(lockProbe.localizedName) === "loginwindow") {',
  '    throw new Error("MAC_LOCKED: The Mac screen is locked. Unlock it and retry; nothing was sent.");',
  '  }',
  '  let front = ws.frontmostApplication;',
  '  if (!front || front.isNil() || Number(front.processIdentifier) !== targetPid) {',
  '    running.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);',
  '    for (let i = 0; i < 16; i++) {',
  '      delay(0.025);',
  '      front = ws.frontmostApplication;',
  '      if (front && !front.isNil() && Number(front.processIdentifier) === targetPid) break;',
  '    }',
  '  }',
  '  front = ws.frontmostApplication;',
  '  if (!front || front.isNil() || Number(front.processIdentifier) !== targetPid) {',
  '    const actualName = front && !front.isNil() ? ObjC.unwrap(front.localizedName) : "unknown";',
  '    throw new Error("APP_FOCUS_FAILED: Could not bring target PID " + targetPid + " to front (frontmost is " + actualName + "). Aborted without sending input.");',
  '  }',
  '  return ObjC.unwrap(running.localizedName);',
  '}',
  'function run(argv) {',
  '  const payload = JSON.parse(argv[0]);',
  '  const targetPid = Number(payload.targetPid || 0);',
  '  const focusedApp = ensureFrontmost(targetPid);',
  '  const results = [];',
  '  for (const step of payload.actions) {',
  '    if (step.op === "sleep") {',
  '      const sec = Math.max(0, Math.min(10, Number(step.ms || 0) / 1000));',
  '      if (sec > 0) delay(sec);',
  '      results.push({ op: "sleep", ms: Number(step.ms || 0) });',
  '      continue;',
  '    }',
  '    if (step.op === "click") {',
  '      const x = Number(step.x);',
  '      const y = Number(step.y);',
  '      const clicks = Math.max(1, Math.min(3, Number(step.clicks || 1)));',
  '      const right = step.button === "right";',
  '      const pt = $.CGPointMake(x, y);',
  '      const downType = right ? $.kCGEventRightMouseDown : $.kCGEventLeftMouseDown;',
  '      const upType = right ? $.kCGEventRightMouseUp : $.kCGEventLeftMouseUp;',
  '      const button = right ? $.kCGMouseButtonRight : $.kCGMouseButtonLeft;',
  '      const moveEv = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, button);',
  '      $.CGEventPost($.kCGHIDEventTap, moveEv);',
  '      for (let i = 1; i <= clicks; i++) {',
  '        const down = $.CGEventCreateMouseEvent(null, downType, pt, button);',
  '        $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i);',
  '        const up = $.CGEventCreateMouseEvent(null, upType, pt, button);',
  '        $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i);',
  '        $.CGEventPost($.kCGHIDEventTap, down);',
  '        delay(0.015);',
  '        $.CGEventPost($.kCGHIDEventTap, up);',
  '        if (i < clicks) delay(0.02);',
  '      }',
  '      results.push({ op: "click", x, y, clicks, button: right ? "right" : "left" });',
  '      continue;',
  '    }',
  '    if (step.op === "move") {',
  '      const points = step.points || [];',
  '      const durationMs = Math.max(0, Math.min(15000, Number(step.durationMs || 0)));',
  '      const stepsPerSeg = Math.max(1, Math.min(200, Number(step.steps || 1)));',
  '      const curEv = $.CGEventCreate(null);',
  '      const curPt = $.CGEventGetLocation(curEv);',
  '      let fromX = curPt.x;',
  '      let fromY = curPt.y;',
  '      const totalSteps = Math.max(1, points.length * stepsPerSeg);',
  '      const stepDelaySec = durationMs > 0 ? durationMs / 1000 / totalSteps : 0;',
  '      for (let p = 0; p < points.length; p++) {',
  '        const toX = Number(points[p].x);',
  '        const toY = Number(points[p].y);',
  '        for (let s = 1; s <= stepsPerSeg; s++) {',
  '          const t = s / stepsPerSeg;',
  '          const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(fromX + (toX - fromX) * t, fromY + (toY - fromY) * t), $.kCGMouseButtonLeft);',
  '          $.CGEventPost($.kCGHIDEventTap, move);',
  '          if (stepDelaySec > 0) delay(stepDelaySec);',
  '        }',
  '        fromX = toX;',
  '        fromY = toY;',
  '      }',
  '      const last = points[points.length - 1] || { x: fromX, y: fromY };',
  '      results.push({ op: "move", x: last.x, y: last.y, points: points.length });',
  '      continue;',
  '    }',
  '    if (step.op === "scroll") {',
  '      const direction = step.direction || "down";',
  '      const amount = Math.max(1, Math.min(100, Number(step.amount || 5)));',
  '      if (step.x !== undefined && step.y !== undefined) {',
  '        const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(Number(step.x), Number(step.y)), $.kCGMouseButtonLeft);',
  '        $.CGEventPost($.kCGHIDEventTap, move);',
  '      }',
  '      const dy = direction === "up" ? amount : direction === "down" ? -amount : 0;',
  '      const dx = direction === "left" ? amount : direction === "right" ? -amount : 0;',
  '      const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, dy, dx);',
  '      $.CGEventPost($.kCGHIDEventTap, ev);',
  '      results.push({ op: "scroll", direction, amount });',
  '      continue;',
  '    }',
  '    if (step.op === "type") {',
  '      const text = String(step.text || "");',
  '      const pb = $.NSPasteboard.generalPasteboard;',
  '      const prev = pb.stringForType($.NSPasteboardTypeString);',
  '      const hasPrev = !prev.isNil();',
  '      const prevStr = hasPrev ? ObjC.unwrap(prev) : "";',
  '      pb.clearContents;',
  '      pb.setStringForType($(text), $.NSPasteboardTypeString);',
  '      const expectedCount = Number(pb.changeCount);',
  '      delay(0.03);',
  '      const down = $.CGEventCreateKeyboardEvent(null, 9, true);',
  '      $.CGEventSetFlags(down, $.kCGEventFlagMaskCommand);',
  '      const up = $.CGEventCreateKeyboardEvent(null, 9, false);',
  '      $.CGEventSetFlags(up, $.kCGEventFlagMaskCommand);',
  '      $.CGEventPost($.kCGHIDEventTap, down);',
  '      $.CGEventPost($.kCGHIDEventTap, up);',
  '      delay(0.12);',
  '      if (hasPrev && Number(pb.changeCount) === expectedCount) {',
  '        pb.clearContents;',
  '        pb.setStringForType($(prevStr), $.NSPasteboardTypeString);',
  '      }',
  '      results.push({ op: "type", typed: text.length });',
  '      continue;',
  '    }',
  '    if (step.op === "key") {',
  '      const code = Number(step.code);',
  '      const mods = step.mods || [];',
  '      let flags = 0;',
  '      for (const mod of mods) {',
  '        if (mod === "cmd") flags |= $.kCGEventFlagMaskCommand;',
  '        else if (mod === "ctrl") flags |= $.kCGEventFlagMaskControl;',
  '        else if (mod === "alt") flags |= $.kCGEventFlagMaskAlternate;',
  '        else if (mod === "shift") flags |= $.kCGEventFlagMaskShift;',
  '      }',
  '      const down = $.CGEventCreateKeyboardEvent(null, code, true);',
  '      const up = $.CGEventCreateKeyboardEvent(null, code, false);',
  '      if (flags) {',
  '        $.CGEventSetFlags(down, flags);',
  '        $.CGEventSetFlags(up, flags);',
  '      }',
  '      $.CGEventPost($.kCGHIDEventTap, down);',
  '      delay(0.015);',
  '      $.CGEventPost($.kCGHIDEventTap, up);',
  '      results.push({ op: "key", code, mods });',
  '      continue;',
  '    }',
  '  }',
  '  return JSON.stringify({ focusedApp, results });',
  '}',
].join('\n');

export async function runMacStrictInputBatch(input: {
  targetPid?: number;
  actions: MacBatchInputAction[];
}): Promise<{ focusedApp: string | null; results: Array<Record<string, unknown>> }> {
  const { stdout } = await execFileAsync(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', jxaStrictBatchScript, '--', JSON.stringify(input)],
    { timeout: 25_000, maxBuffer: 256 * 1024 },
  );
  return JSON.parse(stdout.trim()) as {
    focusedApp: string | null;
    results: Array<Record<string, unknown>>;
  };
}
