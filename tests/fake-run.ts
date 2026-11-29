import { startFakeS3 } from "/opt/data/projects/update-master/tests/fake-s3.ts";
const s3 = await startFakeS3();
console.log(s3.endpoint);
