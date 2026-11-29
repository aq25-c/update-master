import { startFakeLicense } from "./fake-license.ts";
const s = await startFakeLicense(Number(process.env.LICENSE_PORT || 0));
console.log(s.url);
