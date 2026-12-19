'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// On macOS a synchronous child can wait forever for EOF on Node's stdin
// socket, even for one object ID. Hand Git a seekable descriptor instead.
// Unlink it before writing any source. Positional writes leave the read
// offset at zero, and closing the descriptor releases the storage.
function withGitInput(input, run, platform = process.platform) {
    if (platform !== 'darwin') return run({ input, stdio: ['pipe', 'pipe', 'pipe'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-stdin-'));
    let fd;
    try {
        try {
            fd = fs.openSync(path.join(dir, 'input'), 'wx+', 0o600);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
        for (let offset = 0; offset < bytes.length;) {
            const n = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
            if (!n) throw new Error('incomplete Git input');
            offset += n;
        }
        return run({ stdio: [fd, 'pipe', 'pipe'] });
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

module.exports = { withGitInput };
