# media-worker

Worker พกพาได้สำหรับถอดเสียงสื่อ (OneDrive/URL → speech-to-text → สรุปด้วย AI gateway) รันบน Node (container/PaaS) หรือ Cloudflare Workers

ที่มา: ย้ายมาจาก `solo-empire/infra/media-worker/` (2026-10-11) พร้อมประวัติ git ผ่าน `git subtree split`.

- `vendor/media_router.ts` และ `vendor/media-transcription-routing.json` คือสำเนาของ router/registry จาก `solo-empire/infra/api/media_router.ts` และ `infra/platform/media-transcription-routing.json` (ต้นฉบับ routing contract ยังอยู่ใน solo-empire)
- `systems/ai-data/media-transcription-pipeline.md` ใน solo-empire อธิบายสถาปัตยกรรม

## ใช้งาน

```bash
npm ci
npm test                      # unit tests (node --test via tsx)
npm run build                 # dist/node.mjs + dist/cloudflare.mjs
MEDIA_ROUTING_REGISTRY_PATH=vendor/media-transcription-routing.json \
  node --env-file-if-exists=.env.local dist/node.mjs transcribe --url <url> --name <file>
MEDIA_ROUTING_REGISTRY_PATH=vendor/media-transcription-routing.json \
  node --env-file-if-exists=.env.local dist/node.mjs eval --manifest samples.json
docker build -t solo-media-worker .
```

คีย์อยู่ใน `.env.local` (gitignored) ห้าม commit.

เมื่อใช้ file sink หรือ `transcribe` บน Node/Linux โปรแกรมสร้างโฟลเดอร์ผลลัพธ์ใหม่ด้วย permission `0700` และแทนที่ transcript, SRT และ summary ด้วยไฟล์ใหม่ permission `0600`

Sentry (ตัวเลือก): ตั้ง `SENTRY_DSN` บนโฮสต์ที่รัน Node entry; ไม่ตั้ง = ปิด. ส่งเฉพาะ error ที่ผ่าน allowlist (`core/sentry.ts`). สถานะและข้อจำกัดดู `PRODUCT.md`.

## ระดับความเป็นส่วนตัวของไฟล์

โหมด `once`, `loop` และ Cloudflare กำหนด `privacy_class` ให้ทุกไฟล์ที่พบ ตามลำดับนี้

1. โฟลเดอร์ที่ใกล้ไฟล์ที่สุดใน `MEDIA_PRIVACY_FOLDERS` (รวมโฟลเดอร์ย่อย และใช้กับไฟล์ประชุมด้วย)
2. ไฟล์ที่ระบุได้ว่าเป็นประชุมจากแท็ก `[meeting]`, โฟลเดอร์ หรือชื่อไฟล์ = `internal`
3. ไฟล์อื่นทั้งหมด = `private` รวมถึงไฟล์ยาวที่เดาว่าเป็นประชุมจากความยาวอย่างเดียว

```bash
MEDIA_PRIVACY_FOLDERS="/Transcribe/Content=public;/Transcribe/Edit=internal"
```

ใช้พาธเต็มจาก root ของ OneDrive คั่นแต่ละรายการด้วย `;` ค่าที่ใช้ได้คือ `public`, `internal`, `private`, `restricted` ถ้ารูปแบบผิดหรือโฟลเดอร์ซ้ำ โปรแกรมไม่เริ่มทำงาน

ไฟล์ `private` และ `restricted` ไม่ถูกส่งไปผู้ให้บริการถอดเสียงภายนอก โปรแกรมตรวจซ้ำก่อนส่งไฟล์ไปถอดเสียงและก่อนส่ง transcript ไปสรุป โดยถามตำแหน่งปัจจุบันของไฟล์จาก OneDrive ทุกครั้ง ถ้ายืนยันตำแหน่งไม่ได้จะไม่ส่ง และงานรอตรวจใหม่รอบถัดไปโดยเก็บ transcript ไว้ ถ้าไฟล์ต้นฉบับถูกลบหลังถอดเสียงเสร็จ โปรแกรมเขียน transcript โดยไม่ส่งไปสรุป สำหรับงานที่เคยถูกบล็อก ถ้าที่เขียนผลลัพธ์หายไปด้วย (404) งานกลับไป `blocked` และเก็บ transcript ไว้ ระหว่างค้นหาไฟล์ใหม่ ไฟล์ที่ยืนยันตำแหน่งไม่ได้จะถูกข้ามไว้ก่อน (log `media.discovery_pending`) โดยไม่เลื่อน cursor จึงตรวจใหม่รอบถัดไป ส่วนไฟล์อื่นและงานที่ค้างทำต่อตามปกติ งานที่ไม่ผ่านระดับความเป็นส่วนตัว หรือไฟล์ถูกย้ายออกนอก `ONEDRIVE_ROOT_PATH` ก่อนส่ง มีสถานะ `blocked` พร้อมเหตุผลใน `error` และใน log

- ถูกบล็อกก่อนถอดเสียง: งานจบ ไม่เริ่มใหม่เองเมื่อแก้ค่านี้ ให้อัปโหลดเป็นไฟล์ใหม่
- ถูกบล็อกหลังถอดเสียง: transcript ยังเก็บอยู่ใน state store และตรวจใหม่ทุกรอบ (ไม่เกิน `MEDIA_MAX_JOBS_PER_TICK` งาน แยกจากงานปกติ) เมื่อแก้ค่าแล้วเริ่มโปรแกรมใหม่ หรือย้ายไฟล์กลับมาในโฟลเดอร์ที่ส่งได้ งานจะทำต่อเองโดยไม่ถอดเสียงซ้ำ

คำสั่ง `transcribe` และ `eval` ไม่ใช้ค่านี้ เพราะผู้ใช้ระบุ URL ที่จะส่งเอง

## หลักฐานการเขียนผลลัพธ์

บน Node ตั้ง `MEDIA_OUTPUT_RECEIPT_PATH` เพื่อเก็บเวลาของงานที่เขียนผลลัพธ์ครบในไฟล์ส่วนตัว เช่น `.media-worker/output-receipts.jsonl` ใช้พาธเต็มเดียวกันเมื่ออ่านจากโปรแกรมอื่น ไฟล์มีเฉพาะชนิดสัญญาและเวลา UTC โปรแกรมตรวจทะเบียนอ่านได้สูงสุด 4 MiB ต่อไฟล์

โหมด `once` และ `loop` ยืนยันการเขียนทุกไฟล์ก่อนบันทึกสถานะงาน แล้วค่อยลบข้อมูลชั่วคราวและเขียนหลักฐาน หากขั้นตอนหลังบันทึกสถานะมีปัญหา รอบถัดไปทำเฉพาะงานส่วนที่ค้าง โหมด `transcribe` เขียนหลักฐานหลังบันทึกผลลัพธ์ครบ และแจ้งบนหน้าคำสั่งหากไฟล์หลักฐานเขียนไม่ได้
