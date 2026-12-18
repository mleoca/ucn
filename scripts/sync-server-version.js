// npm version runs this before committing the release. Both plugin hosts
// cache by version and launch the same pinned npm package over stdio.
const fs = require('fs');
const path = require('path');
const { name, version } = require('../package.json');

function update(file, edit) {
    const target = path.join(__dirname, '..', file);
    const data = JSON.parse(fs.readFileSync(target, 'utf8'));
    edit(data);
    fs.writeFileSync(target, JSON.stringify(data, null, 2) + '\n');
}

update('server.json', server => {
    server.version = version;
    for (const entry of server.packages) entry.version = version;
});
for (const host of ['claude', 'codex']) {
    update(`plugins/ucn/.${host}-plugin/plugin.json`, plugin => {
        plugin.version = version;
    });
}
update('plugins/ucn/.mcp.json', config => {
    config.mcpServers.ucn.args = ['-y', `${name}@${version}`, '--mcp'];
});
