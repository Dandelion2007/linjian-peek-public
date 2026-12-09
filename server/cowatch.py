"""Private co-watch clip queue. Auth is supplied by the existing Palm server."""
import hashlib, io, json, re, shutil, threading, time, uuid, wave, zipfile
from datetime import datetime, timezone
from pathlib import Path

MAX_PACKET=12*1024*1024
JOB_RE=re.compile(r"^[a-f0-9]{32}$")
class Clips:
    def __init__(self, root):
        self.root=Path(root)/"cowatch"; self.root.mkdir(parents=True,exist_ok=True)
        self.lock=threading.RLock()
    def path(self, job):
        if not JOB_RE.fullmatch(job): raise ValueError("invalid_job_id")
        return self.root/job
    def load(self,job):
        return json.loads((self.path(job)/"result.json").read_text())
    def save(self,value):
        d=self.path(value["job_id"]);tmp=d/"result.tmp"
        tmp.write_text(json.dumps(value,ensure_ascii=False));tmp.replace(d/"result.json")
    def cleanup(self):
        for d in self.root.iterdir():
            if d.is_dir() and JOB_RE.fullmatch(d.name) and time.time()-d.stat().st_mtime>86400:
                shutil.rmtree(d)
    def put(self,packet):
        if not packet or len(packet)>MAX_PACKET: raise ValueError("clip_too_large")
        with zipfile.ZipFile(io.BytesIO(packet)) as z:
            entries=z.infolist();names=[v.filename for v in entries]
            if len(names)!=len(set(names)) or set(names)-{"manifest.json","timeline.jpg","audio.wav"} or not {"manifest.json","timeline.jpg"}.issubset(names):raise ValueError("invalid_clip")
            limits={"manifest.json":32768,"timeline.jpg":2*1024*1024,"audio.wav":9600044}
            if any(x.file_size>limits[x.filename] for x in entries):raise ValueError("clip_too_large")
            meta=json.loads(z.read("manifest.json"));job=str(meta.get("job_id",""));self.path(job)
            if meta.get("window_seconds") not in [20,30,60,120,180,300]:raise ValueError("invalid_window")
            image=z.read("timeline.jpg")
            if not image.startswith(b"\xff\xd8"):raise ValueError("invalid_image")
            wav=z.read("audio.wav") if "audio.wav" in names else b""
            duration=0;nonzero=False
            if wav:
                with wave.open(io.BytesIO(wav)) as w:
                    if (w.getnchannels(),w.getsampwidth(),w.getframerate())!=(1,2,16000) or w.getnframes()>4800000:raise ValueError("invalid_audio")
                    pcm=w.readframes(w.getnframes());duration=len(pcm)//32;nonzero=any(pcm)
        digest=hashlib.sha256(packet).hexdigest()
        with self.lock:
            self.cleanup();d=self.path(job)
            if d.exists():
                old=self.load(job)
                if old["packet_sha256"]!=digest:raise ValueError("job_content_changed")
                return old
            if len(list(self.root.iterdir()))>=12:raise ValueError("clip_queue_full")
            d.mkdir(mode=0o700)
            try:
                (d/"timeline.jpg").write_bytes(image)
                (d/"manifest.json").write_text(json.dumps(meta,ensure_ascii=False))
                if nonzero:(d/"audio.wav").write_bytes(wav)
                result={"ok":True,"job_id":job,"read_id":str(meta.get("read_id",""))[:32],"session_id":str(meta.get("session_id",""))[:80],"device_id":str(meta.get("device_id",""))[:80],"uploaded_at_ms":int(time.time()*1000),"window_seconds":meta["window_seconds"],"frames":meta.get("frames",[])[:6],"audio_start_at_ms":meta.get("audio_start_at_ms",0),"audio_end_at_ms":meta.get("audio_end_at_ms",0),"audio_duration_ms":duration,"status":"queued" if nonzero else "no_audio","audio_state":"samples_received" if nonzero else ("silent_or_blocked" if wav else str(meta.get("audio_state","disabled"))[:80]),"transcript":"","segments":[],"packet_sha256":digest}
                self.save(result)
            except Exception:
                shutil.rmtree(d);raise
            return result
    def claim(self):
        with self.lock:
            self.cleanup()
            for p in sorted(self.root.glob("*/result.json"),key=lambda x:x.stat().st_mtime):
                r=json.loads(p.read_text())
                if r["status"]=="queued" or (r["status"]=="processing" and time.time()>r.get("lease_until",0)):
                    r.update(status="processing",lease=uuid.uuid4().hex,lease_until=time.time()+1800)
                    self.save(r);return r
            return None
    def complete(self,data):
        with self.lock:
            r=self.load(str(data.get("job_id","")))
            if r.get("status")!="processing" or data.get("lease")!=r.get("lease"):raise ValueError("stale_job_lease")
            if data.get("status") not in ["done","failed"]:raise ValueError("invalid_status")
            segments=data.get("segments",[])
            if not isinstance(segments,list) or len(segments)>1000:raise ValueError("invalid_segments")
            r.update(status=data["status"],transcript=str(data.get("transcript",""))[:24000],segments=segments,segment_timing="audio_chunk_bounds",model=str(data.get("model",""))[:100],elapsed_ms=data.get("elapsed_ms",0),error=str(data.get("error",""))[:200])
            r.pop("lease",None);r.pop("lease_until",None);self.save(r)
            (self.path(r["job_id"])/"audio.wav").unlink(missing_ok=True)
            return r
    def latest(self,device):
        with self.lock:
            found=[json.loads(p.read_text()) for p in self.root.glob("*/result.json")]
            found=[r for r in found if not device or r["device_id"]==device]
            return max(found,key=lambda r:r["uploaded_at_ms"]) if found else None

    def legacy_screenshot_names(self):
        # Old uploads also copied their contact sheet into the live screenshot queue.
        return {"peek_"+str(json.loads(p.read_text())["uploaded_at_ms"])+".jpg"
                for p in self.root.glob("*/result.json")}

    def describe(self,record):
        """Read one upload, without capturing, claiming, or changing its retention."""
        r={k:v for k,v in record.items() if k not in ("lease","lease_until","packet_sha256")}
        d=self.path(r["job_id"])
        manifest=d/"manifest.json"
        meta=json.loads(manifest.read_text()) if manifest.exists() else {}
        source=meta.get("source_app") if isinstance(meta.get("source_app"),dict) else {}
        package=str(source.get("package_name") or meta.get("source_package") or "")[:200]
        name=str(source.get("app_name") or meta.get("source_app_name") or "")[:200]
        r["source_app"]={"package_name":package or None,"app_name":name or None,
                         "status":"reported_by_client" if package or name else "not_reported_by_client"}
        frame_times=[int(f["captured_at_ms"]) for f in r.get("frames",[]) if isinstance(f,dict) and f.get("captured_at_ms")]
        audio_ms=int(r.get("audio_duration_ms") or 0)
        r.update(kind="cowatch_upload",read_only=True,video_included=False,
                 uploaded_at=datetime.fromtimestamp(r["uploaded_at_ms"]/1000,timezone.utc).isoformat(),
                 duration_ms=audio_ms or (max(frame_times)-min(frame_times) if frame_times else None),
                 duration_basis="audio_samples" if audio_ms else "representative_frame_span",
                 frame_count=len(r.get("frames",[])),
                 metadata_content_type="application/json")
        image=d/"timeline.jpg"
        r["image"]={"available":image.is_file(),"content_type":"image/jpeg","layout":"representative_frame_contact_sheet",
                    "path":"/api/cowatch/image?job_id="+r["job_id"]}
        if image.is_file():
            raw=image.read_bytes()
            r["image"].update(size_bytes=len(raw),sha256=hashlib.sha256(raw).hexdigest())
        r["audio"]={"recorded_duration_ms":audio_ms,"samples_received":r.get("audio_state")=="samples_received",
                    "raw_available":(d/"audio.wav").is_file(),"content_type":"audio/wav",
                    "format":"PCM_S16LE/16000Hz/mono","transcription_status":r["status"],
                    "read_method":"transcript_and_segments_in_this_result",
                    "raw_access":"worker_only_while_processing; deleted_after_transcription"}
        r["retention"]={"max_age_seconds":86400,"storage":"existing_server_local_directory",
                        "survives_redeploy":False}
        return r

def dispatch(handler,method,path,query):
    if not path.startswith("/api/cowatch/"):return False
    if not handler._require_token():return True
    c=handler.state.cowatch
    try:
        if method=="POST" and path=="/api/cowatch/upload":
            n=int(handler.headers.get("Content-Length",0))
            if n<=0 or n>MAX_PACKET:handler._json(413,{"ok":False,"error":"clip_too_large"});return True
            raw=handler.rfile.read(n)
            if len(raw)!=n:raise ValueError("incomplete_clip")
            r=c.put(raw)
            handler._json(200,r)
        elif method=="GET" and path=="/api/cowatch/latest":
            r=c.latest(query.get("device_id",[""])[0])
            if r:handler._json(200,c.describe(r))
            else:handler._json(404,{"ok":False,"error":"no_uploaded_clip","kind":"cowatch_upload"})
        elif method=="GET" and path=="/api/cowatch/image":
            job=query.get("job_id",[""])[0];r=c.load(job)
            device=query.get("device_id",[""])[0]
            if device and device!=r["device_id"]:raise FileNotFoundError()
            handler._send_bytes(200,(c.path(job)/"timeline.jpg").read_bytes(),"image/jpeg")
        elif method=="POST" and path=="/api/cowatch/claim":handler._json(200,{"ok":True,"job":c.claim()})
        elif method=="POST" and path=="/api/cowatch/complete":
            n=int(handler.headers.get("Content-Length",0))
            if n<1 or n>128000:raise ValueError("invalid_result_size")
            handler._json(200,c.complete(json.loads(handler.rfile.read(n))))
        elif method=="GET" and path=="/api/cowatch/audio":
            job=query.get("job_id",[""])[0];r=c.load(job)
            if r["status"]!="processing" or query.get("lease",[""])[0]!=r.get("lease"):raise ValueError("stale_job_lease")
            handler._send_bytes(200,(c.path(job)/"audio.wav").read_bytes(),"audio/wav")
        elif method=="GET" and path=="/api/cowatch/result":
            job=query.get("job_id",[""])[0]
            r=c.load(job) if job else c.latest(query.get("device_id",[""])[0])
            if r:
                r.pop("lease",None);r.pop("lease_until",None);r.pop("packet_sha256",None)
                handler._json(200,r)
            else:handler._json(404,{"ok":False,"error":"no_uploaded_clip"})
        else:handler._json(404,{"ok":False,"error":"unknown_cowatch_route"})
    except FileNotFoundError:handler._json(404,{"ok":False,"error":"clip_not_found"})
    except (ValueError,KeyError,TypeError,zipfile.BadZipFile,wave.Error):handler._json(400,{"ok":False,"error":"invalid_clip_or_result"})
    return True
