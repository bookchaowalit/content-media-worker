# Runbook — ปล่อย ย้อนกลับ และตรวจ

repo นี้ไม่มี workflow ที่ deploy ให้ ทุกขั้นด้านล่างต้องสั่งเอง สถาปัตยกรรมและความหมายของแต่ละสถานะอยู่ที่ [02-architecture.md](../DOCPACK/02-architecture.md)

เลือกรันที่เดียวต่อหนึ่ง state store ล็อกกันรอบซ้อนมีเฉพาะ `MEDIA_STATE=upstash` ที่เก็บแบบอื่นไม่มีล็อก ถ้ารันสองตัวพร้อมกันอาจส่งถอดเสียงซ้ำและเสียเงินซ้ำ

## 1. ก่อนปล่อย

```bash
npm ci
npm run typecheck
npm test
npm run build
```

ค่าที่ต้องมีคือ `ONEDRIVE_CLIENT_ID`, `AI_GATEWAY_URL`, `AI_GATEWAY_TOKEN` และคีย์ของผู้ให้บริการถอดเสียงอย่างน้อยหนึ่งราย (Azure ต้องมี region หรือ endpoint ด้วย) ถ้าใช้ `MEDIA_STATE=upstash` ต้องมี `UPSTASH_REDIS_REST_URL` และ `UPSTASH_REDIS_REST_TOKEN` ด้วย

ตรวจว่า `AI_GATEWAY_TOKEN` ถูกต้องก่อนปล่อย เพราะเมื่อ gateway ตอบ 401 หรือ 403 งานเป็น `failed` ทันที และ transcript ที่ถอดเสียงแล้วถูกลบ

## 2. Container

### ปล่อย

ใช้ commit เป็น tag เพื่อให้ย้อนกลับได้ build จาก clone ที่สะอาด เพราะ `Dockerfile` คัดลอกทั้งโฟลเดอร์เข้า build stage และ repo ไม่มี `.dockerignore`

```bash
TAG=$(git rev-parse --short HEAD)
docker build -t solo-media-worker:$TAG .

# ครั้งแรกเท่านั้น: เชื่อม OneDrive แล้วเก็บ token ใน state store
docker run --rm --env-file <env-file> solo-media-worker:$TAG node node.mjs login

docker run -d --name media-worker --env-file <env-file> solo-media-worker:$TAG
```

- image รัน `loop` เป็นค่าเริ่มต้น และตั้ง `MEDIA_STATE=upstash`, `MEDIA_SINK=onedrive` ค่าใน env file ทับค่าเหล่านี้ได้ `.env.example` ตั้ง `MEDIA_STATE=file` จึงต้องตรวจก่อนใช้กับ container
- ถ้าใช้ `MEDIA_STATE=file` ต้องให้ `MEDIA_STATE_PATH` อยู่ใน volume ที่ผู้ใช้ `node` เขียนได้ ไม่เช่นนั้นสถานะหายไปพร้อม container
- ถ้าใช้ scheduler ภายนอก ให้รัน `node node.mjs once` แทน `loop`

### ย้อนกลับ

```bash
docker stop --time 600 media-worker
docker rm media-worker
docker run -d --name media-worker --env-file <env-file> solo-media-worker:<tag เดิม>
```

`loop` รับ SIGTERM แล้วทำรอบปัจจุบันให้จบก่อนหยุด จึงให้เวลาไว้ ถ้าถูกบังคับหยุดกลางรอบ ล็อกบน Upstash ค้างได้ถึง 900 วินาที ระหว่างนั้นรอบใหม่ log `media.tick_skipped`

เก็บ image เดิมไว้ เพราะการ build commit เดิมซ้ำอาจไม่ได้ image เหมือนเดิม: base image ไม่ได้ตรึง digest และ `Dockerfile` อัปเดตแพ็กเกจของระบบทุกครั้งที่ build ถ้าไม่มี image เดิม ให้ checkout commit เดิมแล้ว build ใหม่

## 3. Cloudflare Worker

### ปล่อย

1. คัดลอก `wrangler.toml.example` เป็น `wrangler.toml` (อยู่ใน `.gitignore`) แล้วใส่ id ของ KV namespace และ `AI_GATEWAY_URL`
2. ตั้ง secret ด้วย `npx wrangler secret put <ชื่อ>` ตามรายการในไฟล์ตัวอย่าง Worker ไม่มีคำสั่ง `login` จึงต้องใส่ `ONEDRIVE_REFRESH_TOKEN` ครั้งแรก หลังจากนั้น token ที่เปลี่ยนใหม่เก็บใน state store
3. build แล้วปล่อย

```bash
npm ci
npm run build:cloudflare && npx wrangler deploy
```

ไฟล์ตัวอย่างตั้ง cron ทุก 10 นาที Worker ใช้ `MEDIA_SINK=onedrive` เท่านั้น

### ย้อนกลับ

ปล่อย commit เดิมซ้ำจากโฟลเดอร์เดิมที่มี `wrangler.toml` อยู่แล้ว

```bash
git checkout <commit เดิม>
npm ci
npm run build:cloudflare && npx wrangler deploy
```

ใช้ KV namespace เดิมใน `wrangler.toml` เพื่อให้งานที่ค้างทำต่อได้

## 4. ข้อควรระวังเมื่อย้อนกลับ

- **อย่าย้อนไปก่อน commit `b5acdf8`** รุ่นก่อนหน้านั้นถือว่าไฟล์ที่ไม่ใช่ประชุมเป็น `public` และส่งไปผู้ให้บริการภายนอก งานที่ถูกบล็อกหลังถอดเสียงจะหลุดจาก `jobs:active` และไม่ทำต่อเองแม้กลับมารุ่นใหม่
- การย้อนโค้ดไม่ย้อนสถานะงาน ไฟล์ผลลัพธ์ที่เขียนแล้ว หรือค่าใช้จ่ายที่เกิดแล้ว
- อย่าเอาสำเนาเก่าของ state store มาทับ งานที่เสร็จแล้วอาจถูกส่งซ้ำ และ OneDrive token ในสำเนาอาจเก่าเกินใช้ ถ้าใช้ไม่ได้ให้รัน `login` ใหม่
- งานที่ `failed` ระหว่างรุ่นที่มีปัญหาไม่เริ่มใหม่เอง ให้อัปโหลดเป็นไฟล์ใหม่

## 5. ตรวจ

### ตรวจว่าโปรแกรมเริ่มได้ (ไม่เรียก API)

```bash
docker run --rm solo-media-worker:<tag> node node.mjs once; echo "exit=$?"
```

เมื่อไม่ใส่ค่าใดเลย ต้องได้ `media.startup_failed` พร้อม `UPSTASH_REDIS_REST_URL is not set` และ `exit=1` แปลว่า image เริ่มทำงานและหยุดเพราะขาดค่าตามที่ควรเป็น

ถ้าใส่ค่าครบ `once` คือรอบจริง อาจส่งไฟล์ไปถอดเสียงและสรุปซึ่งเสียเงิน

### Cloudflare Worker: `GET /healthz`

```bash
curl -fsS https://<worker-host>/healthz
```

ต้องได้ HTTP 200 และ `{"status":"ok"}` คำตอบนี้บอกเพียงว่า Worker ตอบ HTTP ได้ ไม่ได้ตรวจค่า, OneDrive, state store หรือผลของ cron path อื่นก็ได้คำตอบเดียวกัน ต้องดูผลรอบล่าสุดด้านล่างด้วย

### Node: ไม่มี HTTP

Node entry ไม่เปิดพอร์ต จึงไม่มี `/healthz` ให้ดูผลรอบล่าสุดแทน

### รอบล่าสุดสำเร็จหรือไม่ (ทุกโหมด)

log เป็น JSON บรรทัดละหนึ่งเหตุการณ์ สำหรับ container:

```bash
docker logs --since 15m media-worker
```

รอบที่จบปกติมี `media.tick` และรอบที่ดีมี `skipped_locked: false` กับ `failed: 0`

| โหมด | ควรเห็น `media.tick` | ถ้ารอบล้มเหลว |
|---|---|---|
| `once` | หนึ่งครั้ง และ exit code 0 | `media.config_invalid` หรือ `media.startup_failed` และ exit code 1 |
| `loop` | ทุก `MEDIA_POLL_INTERVAL_SECONDS` (ค่าเริ่มต้น 300 วินาที) บวกเวลาที่รอบนั้นใช้ | `media.tick_failed` แล้วลองรอบถัดไป |
| Cloudflare | ทุกครั้งที่ cron ทำงาน | `media.config_invalid` หรือไม่มี `media.tick` เลย เพราะ entry นี้ไม่ log ข้อผิดพลาดของรอบ |

exit code 0 ของ `once` แปลว่ารอบจบ ไม่ได้แปลว่าทุกงานสำเร็จ ให้ดูเพิ่ม:

- `media.done`: งานเขียนผลลัพธ์ครบ
- `media.failed`: งานจบแบบล้มเหลว มีเหตุผลใน `reason`
- `media.blocked` หรือ `media.discovered` ที่ `status` เป็น `blocked`: ไม่ได้ส่งไฟล์ออก ไม่นับใน `failed`
- งานที่กำลังรอลองซ้ำไม่มี log แยก ให้ดู `active` ใน `media.tick` ที่ไม่ลดลง แล้วอ่าน `attempts` และ `error` ใน `job:<id>` ของ state store

บน Node ถ้าตั้ง `MEDIA_OUTPUT_RECEIPT_PATH` ไว้ บรรทัดสุดท้ายของไฟล์คือหลักฐานของงานที่เขียนผลลัพธ์ครบ โดยมีเวลาใน `completed_at` รอบที่ไม่มีงานเสร็จไม่เพิ่มบรรทัด
