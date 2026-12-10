# Sno Station memory for OpenCode

Run `sno setup --harness opencode` to install the memory server plugin for OpenCode 2. It adds a brief at the first prompt, recalls relevant memory for each prompt, and captures completed turns under the OpenCode session ID. It uses the same Sno Station memory settings and service as the other agents.

Use `sno memory recall <query> --harness opencode` from your project to search memory directly. Run `sno doctor` to check setup.
