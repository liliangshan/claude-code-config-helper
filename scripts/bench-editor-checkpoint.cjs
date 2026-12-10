/** @file Offline H19 checkpoint benchmark. Run after compile; creates only synthetic data below os.tmpdir(). */
'use strict';
const { performance } = require('node:perf_hooks');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EditorConversationStore } = require('../out/editorChat/store');
const { replaceCheckpoint } = require('../out/sharedFiles/checkpoint');
const { setTimeout: delay } = require('node:timers/promises');

/**
 * Observe one checkpoint (or its no-save control) in the benchmark process. The immediate is queued
 * before work starts, like an already pending host callback. The 2 ms timer also observes blocking
 * after admission. Report overshoot, not interval length, and keep parsing/readback outside this window.
 * @param {() => Promise<unknown>} action Synthetic workload, invoked in this turn.
 * @returns {Promise<{dispatchMs:number, maxTimerLagMs:number, ticks:number}>} Scheduling probes only, not Webview input latency.
 */
async function observeWindow(action) {
    const interval = 2, start = performance.now();
    let ticks = 0, maxTimerLagMs = 0, due = start + interval, timer;
    /** Sample timer overshoot until the save/no-save window closes. */
    function tick() {
        const now = performance.now(); ticks++; maxTimerLagMs = Math.max(maxTimerLagMs, now - due);
        due = now + interval; timer = setTimeout(tick, interval);
    }
    timer = setTimeout(tick, interval);
    const dispatch = new Promise(resolve => setImmediate(() => resolve(performance.now() - start)));
    try {
        await action();
        // Observe both the work and its final delayed callback; short windows have identical nominal duration.
        await delay(Math.max(interval + 1, 64 - (performance.now() - start)));
        const dispatchMs = await dispatch;
        if (!ticks) throw new Error('No timer observations');
        return {dispatchMs, maxTimerLagMs, ticks};
    } finally { clearTimeout(timer); }
}

/** Return the median of warmed samples in milliseconds, rounded for human comparison. */
function median(samples) {
    const ordered = samples.slice().sort((a, b) => a - b);
    return Number(ordered[Math.floor(ordered.length / 2)].toFixed(2));
}

/** Measure synchronous save admission and end-to-end atomic commit on a disposable conversation. */
async function measure(root, messages, imageBytes) {
    const id = randomUUID();
    const store = new EditorConversationStore(root, id);
    const records = Array.from({ length: messages }, (_, i) => ({ id: String(i), role: 'assistant', createdAt: i,
        segments: [{ kind: 'markdown', text: 'x'.repeat(2048) }] }));
    if (imageBytes) records[0].segments.push({ kind: 'image', imageUrl: 'data:image/png;base64,' + 'A'.repeat(imageBytes) });
    const value = { version: 1, conversationId: id, cwd: root, title: 'fixture', createdAt: 1, updatedAt: 1, revision: 0,
        messages: records, lastRunState: 'running', settings: { normalModel: 'p/m', taskFlowModel: '', compactionModel: '',
            reasoningEffort: 'auto', permissionMode: 'default', subagentsEnabled: false, autoCompactEnabled: false, cacheTtl: 'default', codePreviewEnabled: false } };
    const admission = [], total = [], parse = [], writeOnly = [], idle = [], saving = [];
    const file = path.join(root, '.LLSOAI', 'editor-sessions', id, 'meta.json');
    let bytes = 0;
    await store.acquire();
    try {
        for (let i = 0; i < 9; i++) {
            let sync, elapsed, control, work;
            const save = async () => {
                value.revision++;
                const start = performance.now();
                const commit = store.save(value);
                sync = performance.now() - start;
                await commit;
                elapsed = performance.now() - start;
            };
            // Alternate paired windows on the same resident history. Run the independent probes afterwards.
            if (i % 2 === 0) control = await observeWindow(() => Promise.resolve());
            work = await observeWindow(save);
            if (i % 2 !== 0) control = await observeWindow(() => Promise.resolve());
            const text = await fs.readFile(file, 'utf8');
            const before = performance.now(); const loaded = JSON.parse(text); const parsed = performance.now() - before;
            if (loaded.revision !== value.revision || loaded.messages.length !== messages || loaded.messages.at(-1).id !== String(messages - 1)) throw new Error('Incomplete fixture checkpoint');
            bytes = Buffer.byteLength(text);
            const writeStart = performance.now();
            await replaceCheckpoint(path.join(root, 'write-only.json'), text);
            const written = performance.now() - writeStart;
            if (i >= 2) {
                admission.push(sync); total.push(elapsed); parse.push(parsed); writeOnly.push(written);
                idle.push(control); saving.push(work);
            }
        }
        // Each window contributes one worst timer overshoot. Keep the worst observed tail as well as the median.
        const summarize = windows => ({ callbackMs: median(windows.map(w => w.dispatchMs)),
            maxLagMedianMs: median(windows.map(w => w.maxTimerLagMs)),
            maxLagWorstMs: Number(Math.max(...windows.map(w => w.maxTimerLagMs)).toFixed(2)), ticks: windows.reduce((n,w) => n+w.ticks,0) });
        return { messages, imageBytes, bytes, samples: total.length, syncMs: median(admission), parseOnlyMs: median(parse),
            writeOnlyMs: median(writeOnly), saveMs: median(total), idle: summarize(idle), saving: summarize(saving) };
    } finally { await store.release(); }
}

/** Run sequentially with no live workspace, model, credentials, or host process access. */
async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccai-checkpoint-bench-'));
    try { for (const [n, img] of [[80, 0], [800, 0], [800, 4*1024*1024]]) console.log(JSON.stringify(await measure(root, n, img))); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
}
main().catch(() => { console.error('Synthetic checkpoint measurement failed'); process.exitCode = 1; });
