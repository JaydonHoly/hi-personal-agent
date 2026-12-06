---
name: extension-creator
description: Create and validate a Personal Agent extension when a workflow needs an independently installable package or a managed process.
---

# Create a Personal Agent extension

1. Use a registered MCP connection for an existing tool and a Skill for instructions. Create an extension when those resources need a common installable identity or when new process code needs a managed host port.
2. Install the matching `@personal-agent/extension-sdk` in the authoring project. Run `personal-agent-extension init <empty-directory> <publisher.name>` using its local binary. Keep the Manifest description short and put setup and permission details in the package's `README.md`.
3. For resources alone, set `runtime` to `declarative` and remove the backend entry. Reference only the required connections, Skills, context bindings and UI slots. For a process, match `defineExtension().provides` to the Manifest and request only the host port permissions it uses.
4. Run `personal-agent-extension validate <directory>`. Stage the files and their production dependencies, calculate the host package digest, and install and enable the approved digest through the workspace extension controls.
5. Verify the intended operation with local resources. Disable the extension and check that the contributed routes and views are withdrawn. Reuse the original command and operation IDs when checking an uncertain result.
