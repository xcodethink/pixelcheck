// The background program with a short idle time: node idle.mjs <project> <milliseconds>
import { daemonPlace } from "../../../dist/daemon/place.js";
import { runDaemon } from "../../../dist/daemon/server.js";

await runDaemon({ place: daemonPlace(process.argv[2]), idleMs: Number(process.argv[3]), ready: () => process.send({ ready: true }) });
