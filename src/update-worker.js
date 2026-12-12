import { setPriority } from "node:os";
import { runAutoUpdate } from "./update-install.js";

try { setPriority(10); } catch { /* Scheduling priority is best effort. */ }
await runAutoUpdate(process.argv[2], process.env);
