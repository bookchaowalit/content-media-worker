---
title: solo-media-worker — Architecture
doc_id: ARCH-solo-media-worker
doc_type: architecture
version: 0.1
date: 2026-12-31
status: ร่างเพื่อพิจารณา
owner: Product owner (Book Dev)
---

# solo-media-worker — Architecture

เอกสารนี้อธิบายโค้ดตามที่เป็นอยู่ แผนภาพกระบวนการอยู่ที่ [01-business-process.md](../docs/diagrams/01-business-process.md) วิธีปล่อยและย้อนกลับอยู่ที่ [RUNBOOK.md](../docs/RUNBOOK.md)

## 1. ส่วนประกอบ

| ส่วน | หน้าที่ |
|---|---|
| `entry/node.ts` | คำสั่ง `once`, `loop`, `login`, `transcribe`, `eval` บน Node ไม่มี HTTP server |
| `entry/cloudflare.ts` | `scheduled` รันหนึ่งรอบต่อ cron หนึ่งครั้ง และ `fetch` ตอบสถานะอย่างเดียว |
| `core/config.ts` | อ่านค่าจาก env แล้วเลือก state store, sink และตัวสรุป |
| `core/pipeline.ts` | `runTick`: หนึ่งรอบของงาน ใช้ร่วมกันทั้งสอง entry |
| `core/privacy.ts` | กำหนด `privacy_class` ของไฟล์ |
| `sources/onedrive.ts` | หาไฟล์ใหม่ ขอ URL ของไฟล์ และเขียนผลลัพธ์กลับผ่าน Microsoft Graph |
| `vendor/` | router และ registry ที่เลือกผู้ให้บริการถอดเสียง |
| `stt/` | adapter ของผู้ให้บริการถอดเสียงแต่ละราย |
| `summarize/` | สรุปผ่าน AI gateway |
| `state/kv.ts` | Upstash Redis และ Cloudflare KV ส่วนไฟล์ JSON อยู่ใน `entry/node.ts` |

## 2. งานหนึ่งชิ้นเดินอย่างไร

### จากไฟล์ใน OneDrive (`once`, `loop`, Cloudflare)

แต่ละรอบ (`runTick`) เลื่อนงานหนึ่งชิ้นไปได้หนึ่งขั้น และบันทึกสถานะทุกขั้น

1. **ค้นหา**: ถาม Graph delta ของ `ONEDRIVE_ROOT_PATH` (ค่าเริ่มต้น `/Transcribe`) รับเฉพาะไฟล์ชนิด `video/*` และ `audio/*` รอบแรกเริ่มนับจากปัจจุบัน ไม่ทำไฟล์เก่า ยกเว้นตั้ง `MEDIA_BACKFILL`
2. **เลือกเส้นทาง**: กำหนด `privacy_class` แล้วให้ router เลือกชนิดเนื้อหา ภาษา และผู้ให้บริการ ได้งานสถานะ `queued` หรือ `blocked`
3. **ส่งถอดเสียง** (`queued` → `submitting`): ยืนยันตำแหน่งไฟล์และระดับความเป็นส่วนตัวอีกครั้ง แล้วส่ง URL ชั่วคราวให้ผู้ให้บริการไปดึงไฟล์เอง worker ไม่ดาวน์โหลดไฟล์สื่อ
   - Speechmatics, Azure, Gladia และ AssemblyAI คืนหมายเลขงาน สถานะเป็น `submitted` แล้วถามผลในรอบถัดไป
   - ElevenLabs และ Deepgram คืน transcript ทันที สถานะเป็น `transcribed`
4. **สรุป** (`transcribed`): ยืนยันตำแหน่งไฟล์อีกครั้ง แล้วส่ง transcript ไป AI gateway ถ้ายาวเกิน `MEDIA_SUMMARY_CHUNK_CHARS` จะย่อทีละส่วนก่อน
5. **เขียนผลลัพธ์**: `<ชื่อไฟล์>.summary.md`, `.transcript.srt` และ `.transcript.json` ไปที่ sink (ไม่มี summary ถ้าไฟล์ต้นฉบับถูกลบหลังถอดเสียง)
6. **จบ**: บันทึก `done` ก่อน แล้วลบ transcript กับ summary ออกจาก state store

หนึ่งรอบเลื่อนงานปกติไม่เกิน `MEDIA_MAX_JOBS_PER_TICK` งาน (ค่าเริ่มต้น 5) โดยเริ่มจากงานที่บันทึกล่าสุดเก่าที่สุด

### จาก URL (`transcribe`)

`entry/tools.ts` ส่ง URL ที่ผู้ใช้ระบุไปถอดเสียง แล้วรอจนเสร็จในคำสั่งเดียว (ถามผลทุก 15 วินาที ไม่เกิน 90 นาที) สรุปเมื่อมี `AI_GATEWAY_URL` และ `AI_GATEWAY_TOKEN` และไม่ได้ใส่ `--no-summary` จากนั้นเขียนไฟล์ลงโฟลเดอร์ในเครื่อง คำสั่งนี้ไม่ใช้ OneDrive, state store, การลองซ้ำ หรือผู้ให้บริการสำรอง

## 3. สถานะเก็บที่ไหน

`MEDIA_STATE` เลือกที่เก็บ

| ที่เก็บ | ใช้ได้บน | ล็อกกันรอบซ้อน |
|---|---|---|
| `upstash` | Node และ Cloudflare; Docker image ตั้งค่านี้ไว้ | มี (หมดอายุใน 900 วินาที) |
| `file` (`MEDIA_STATE_PATH`, ค่าเริ่มต้น `.media-worker/state.json`) | Node; ใช้เมื่อไม่ตั้ง `MEDIA_STATE` | ไม่มี ต้องรันตัวเดียว |
| Cloudflare KV (binding `MEDIA_KV`) | Cloudflare; ใช้เมื่อไม่ตั้ง `MEDIA_STATE` | ไม่มี |

| คีย์ (Upstash เติม `media:` ข้างหน้า) | เนื้อหา |
|---|---|
| `jobs:active` | รหัสงานที่ยังต้องทำต่อ |
| `job:<id>` | สถานะ ผู้ให้บริการ จำนวนครั้งที่ลอง และเหตุผลที่ผิดพลาด โค้ดไม่ลบคีย์นี้ |
| `transcript:<id>`, `summary:<id>` | ข้อมูลชั่วคราว ลบเมื่องานจบ |
| `lock:tick` | ล็อกของรอบที่กำลังทำ |
| `onedrive:delta_link` | ตำแหน่งล่าสุดที่ค้นหาถึง |
| `onedrive:refresh_token` | token ของ OneDrive ที่ถูกเปลี่ยนตามการใช้งาน |

สถานะของงานคือ `queued`, `submitting`, `submitted`, `transcribed`, `done`, `failed`, `blocked`

## 4. เลือกผู้ให้บริการอย่างไร

ถอดเสียง (`decideMediaRoute` ใน `vendor/media_router.ts`):

1. ไฟล์ที่ `privacy_class` ไม่ใช่ `public` หรือ `internal` ถูกบล็อก
2. เอารายชื่อตามภาษาจาก `stt_routes` ใน registry ถ้าไม่รู้ภาษาใช้รายการ `mixed`
3. ตัดรายที่ไม่รองรับภาษา ขาดความสามารถที่ชนิดเนื้อหาต้องใช้ (ไฟล์ประชุมต้องแยกผู้พูดได้) หรือไม่ได้ตั้งคีย์
4. รายที่มีผล `own_eval` อายุไม่เกิน 90 วันมาก่อน เรียงจากอัตราผิดน้อยไปมาก ที่เหลือเรียงตาม registry ตอนนี้ทุกรายยังไม่มี `own_eval` จึงใช้ลำดับใน registry
5. รายที่เหลือเป็นตัวสำรองตามลำดับ ถ้าไม่เหลือใครเลย งานเป็น `blocked`

| ภาษา | ลำดับใน registry |
|---|---|
| `th` | Speechmatics, Azure, ElevenLabs, Gladia |
| `en` | ElevenLabs, AssemblyAI, Deepgram, Speechmatics |
| `mixed` | Gladia, ElevenLabs, Speechmatics |

registry ถูกรวมเข้าไฟล์ใน `dist/` ตอน build การแก้ registry จึงมีผลหลัง build ใหม่ ยกเว้นคำสั่ง `eval` ที่อ่านจากไฟล์ คำสั่ง `transcribe` ใช้ `--provider` เลือกเองได้

การสรุปใช้ AI gateway ทางเดียว repo นี้ส่งเพียงชื่อ route และ profile ไม่ได้เลือกโมเดล

## 5. สิ่งที่พังได้

| เหตุการณ์ | สิ่งที่โค้ดทำ |
|---|---|
| ขาดค่าที่จำเป็น | log `media.config_invalid` หรือ `media.startup_failed` พร้อมชื่อตัวแปร Node จบด้วย exit code 1 ส่วน Cloudflare ไม่เริ่มรอบเมื่อพบ `media.config_invalid` |
| ผู้ให้บริการตอบ 429, 5xx, หมดเวลา หรือเครือข่ายหลุด | ลองซ้ำรอบถัดไปจนครบ `MEDIA_MAX_ATTEMPTS` (ค่าเริ่มต้น 5) แล้วเปลี่ยนไปตัวสำรอง (`media.fallback`) ถ้าไม่มีตัวสำรองเป็น `failed` |
| ElevenLabs หรือ Deepgram หมดเวลา | ไม่ส่งซ้ำรายเดิม เพราะอาจคิดเงินแล้ว ไปตัวสำรองทันที |
| ผู้ให้บริการปฏิเสธงาน | ไปตัวสำรองทันที ถ้าไม่มีเป็น `failed` |
| โปรแกรมหยุดระหว่างส่งถอดเสียง | งานค้างที่ `submitting` อย่างน้อย 30 นาทีแล้วส่งใหม่ จึงอาจเสียค่าถอดเสียงซ้ำ |
| งานที่ `submitted` ไม่เสร็จใน 24 ชั่วโมงหลังบันทึกล่าสุด | ไปตัวสำรอง ถ้าไม่มีเป็น `failed` |
| AI gateway ล้มเหลว | ลองซ้ำเฉพาะ 429, 5xx, หมดเวลา หรือเครือข่ายหลุด ไม่มีตัวสรุปสำรอง เมื่อเป็น `failed` transcript ใน state store ถูกลบ โดยยังไม่มีไฟล์ผลลัพธ์ |
| เขียนผลลัพธ์ไม่สำเร็จ | ใช้กฎลองซ้ำเดียวกัน และใช้ summary ที่เก็บไว้ถ้ามี ไม่สรุปซ้ำ |
| ยืนยันตำแหน่งไฟล์ไม่ได้ | ไม่ส่งอะไรออก รอรอบถัดไป (`media.location_pending`) ไม่นับเป็นการลองซ้ำ |
| state store ล้มเหลวตอนงานเป็น `transcribed` | เก็บงานไว้ทำรอบถัดไป (`media.state_pending`) |
| ไฟล์สถานะในเครื่องหายหรืออ่านไม่ได้ | โค้ดถือว่าสถานะว่างเปล่า จึงลืมงานเดิมและ token |
| OneDrive ถามไฟล์ใหม่ไม่ได้ | ทั้งรอบล้มเหลว `loop` log `media.tick_failed` แล้วทำรอบถัดไป ส่วน `once` จบด้วย exit code 1 |

งานที่ `failed` ไม่เริ่มใหม่เอง เพราะ `job:<id>` ยังอยู่ ให้อัปโหลดเป็นไฟล์ใหม่ รายละเอียดของงาน `blocked` อยู่ใน [README](../README.md#ระดับความเป็นส่วนตัวของไฟล์)

## 6. ข้อจำกัด

- `vendor/` เป็นสำเนา ไม่มีการซิงก์อัตโนมัติจากต้นฉบับใน repo นี้
- Sentry ใช้ได้เฉพาะ Node entry
- สถานะการใช้งานจริงและช่องว่างอื่นดู [PRODUCT.md](../PRODUCT.md)
