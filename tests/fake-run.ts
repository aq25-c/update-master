import { startFakeS3 } from "/opt/data/projects/update-master/tests/fake-s3.ts";
const s3 = await startFakeS3(Number(process.env.FAKE_PORT || 0), {
  corsFails: process.env.FAKE_CORS_FAIL === "1",
});
console.log(s3.endpoint);
