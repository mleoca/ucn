'use strict';

const { execFileSync } = require('child_process');
const { UcnError } = require('./errors');
const { withGitInput } = require('./git-input');

const MAX_FILE = 10 * 1024 * 1024;
const MAX_BATCH = 2 * MAX_FILE;
const WINDOW = 128;

function failure(change, reason) {
    const file = change.relativePath || change.gitRelativePath || change.oldOid;
    return new UcnError(`git cat-file failed for ${JSON.stringify(file)} — ${reason}`);
}

// Git frames each reply as an ASCII header and, for --batch, exactly
// <size> bytes followed by a newline. A source line can itself look like
// a header. Decode only the requested body, after validating the batch.
function batch(root, wanted, sizesOnly = false) {
    const first = wanted.values().next().value;
    let output;
    try {
        const input = [...wanted.keys()].join('\n') + '\n';
        output = withGitInput(input, options =>
            execFileSync('git', ['cat-file', sizesOnly ? '--batch-check' : '--batch'], {
                ...options, cwd: root, windowsHide: true,
                maxBuffer: 128 * wanted.size + (sizesOnly ? 0 : Math.min(MAX_BATCH, MAX_FILE * wanted.size)),
            }));
    } catch (error) {
        // Never consume a partial reply, even for complete-looking rows.
        if (!sizesOnly && error.code === 'ENOBUFS') return null;
        throw failure(first, error.code || error.signal || `exit ${error.status}`);
    }

    const result = new Map();
    let offset = 0;
    for (const [oid, change] of wanted) {
        const end = output.indexOf(10, offset);
        if (end < 0 || end - offset > 128) throw failure(change, 'invalid object header');
        const header = output.toString('latin1', offset, end);
        if (header === `${oid} missing`) throw failure(change, 'missing base object');
        const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
        if (match?.[1] !== oid) throw failure(change, 'expected a base blob');
        const size = Number(match[2]);
        if (size > MAX_FILE) throw failure(change, 'base blob exceeds 10 MiB');
        offset = end + 1;
        if (sizesOnly) {
            result.set(oid, size);
        } else {
            if (output[offset + size] !== 10) throw failure(change, 'incomplete base blob');
            result.set(oid, output.subarray(offset, offset + size));
            offset += size + 1;
        }
    }
    if (offset !== output.length) throw failure(first, 'unexpected extra output');
    return result;
}

/**
 * Read old sides in diff order. Only full object IDs from the raw diff
 * enter Git's line protocol, never paths. Keep one window of bytes, even
 * when a diff touches many large files. The usual window takes one Git
 * process, including for a single change.
 */
function readBaseBlobs(repoRoot, changes) {
    let blobs = new Map();
    let sizes;
    let next = 0;

    function load(start) {
        const wanted = new Map();
        for (let i = start; i < changes.length && i < start + WINDOW; i++) {
            const change = changes[i];
            const oid = change.oldOid;
            if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw failure(change, 'invalid base object ID');
            if (!wanted.has(oid)) wanted.set(oid, change);
        }
        if (!sizes?.has(changes[start].oldOid)) {
            const result = batch(repoRoot, wanted);
            if (result) return result;
            // Only pay for a size query after an overflowing window. Reuse
            // those sizes across its remaining, lazily read groups.
            sizes = batch(repoRoot, wanted, true);
        }
        const group = new Map();
        let remaining = MAX_BATCH;
        for (const [oid, change] of wanted) {
            const size = sizes.get(oid);
            if (size == null || size > remaining) break;
            group.set(oid, change);
            remaining -= size;
        }
        const result = batch(repoRoot, group);
        if (!result) throw failure(changes[start], 'base blobs exceeded their reported sizes');
        return result;
    }

    return change => {
        if (changes[next] !== change) next = changes.indexOf(change);
        if (next < 0) throw failure(change, 'unknown base change');
        if (!blobs.has(change.oldOid)) {
            blobs.clear();
            blobs = load(next);
        }
        next++;
        return blobs.get(change.oldOid).toString('utf8');
    };
}

module.exports = { readBaseBlobs };
