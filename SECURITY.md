# Reporting a security issue in UCN

Please keep reports private. Public issues, pull requests and discussions
can expose users before a fix is available.

Use **Report a vulnerability** on the [repository security page](https://github.com/mleoca/ucn/security/advisories)
if the button is available. Otherwise, email the npm maintainer directly.
To find the current address, run this command from a trusted directory.

```sh
npm owner ls ucn --registry=https://registry.npmjs.org/
```

Include the UCN and Node.js versions, operating system, CPU architecture,
installation method, affected command or interface, and the impact you
observed. A small source example and the expected and actual results are
helpful. Mention any changes to the installed dependencies.

Remove credentials, private paths and proprietary code. Do not send a full
repository or cache. If you would like public credit, include the name or
handle you prefer. Please coordinate disclosure with the maintainer.
