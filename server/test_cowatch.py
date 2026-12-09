import io,json,os,tempfile,threading,unittest,urllib.request,urllib.error,wave,zipfile,uuid
from pathlib import Path
from http.server import ThreadingHTTPServer
import linjian_server as server

class ClipTransportTest(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();os.environ.update(LINJIAN_TOKEN="test-only",LINJIAN_DATA_DIR=self.tmp.name)
  class H(server.Handler):
   def log_message(self,*args):pass
  H.state=server.State();self.http=ThreadingHTTPServer(("127.0.0.1",0),H)
  threading.Thread(target=self.http.serve_forever,daemon=True).start();self.url="http://127.0.0.1:"+str(self.http.server_port)
 def tearDown(self):self.http.shutdown();self.http.server_close();self.tmp.cleanup()
 def req(self,path,data=None,token="test-only"):
  if isinstance(data,dict):data=json.dumps(data).encode()
  r=urllib.request.Request(self.url+path,data=data,headers={"X-Auth-Token":token})
  with urllib.request.urlopen(r) as s:
   body=s.read();return json.loads(body) if s.headers["Content-Type"].startswith("application/json") else body
 def packet(self,silent=False):
  self.job=uuid.uuid4().hex;wav=io.BytesIO()
  with wave.open(wav,"wb") as w:w.setparams((1,2,16000,0,"NONE","not compressed"));w.writeframes((b"\x00\x00" if silent else b"\x64\x00")*16000)
  b=io.BytesIO()
  with zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED) as z:
   z.writestr("manifest.json",json.dumps({"job_id":self.job,"read_id":self.job[:8],"device_id":"phone","window_seconds":20,"frames":[]}));z.writestr("timeline.jpg",b"\xff\xd8"+b"sample"*100);z.writestr("audio.wav",wav.getvalue())
  return b.getvalue()
 def test_upload_claim_result_and_idempotent_retry(self):
  packet=self.packet();r=self.req("/api/cowatch/upload",packet);self.assertEqual(r["status"],"queued")
  self.assertEqual(self.req("/api/cowatch/upload",packet)["job_id"],self.job)
  job=self.req("/api/cowatch/claim",{})["job"];self.assertEqual(job["status"],"processing")
  audio=self.req("/api/cowatch/audio?job_id="+self.job+"&lease="+job["lease"]);self.assertTrue(audio.startswith(b"RIFF"))
  self.assertIsNone(self.req("/api/cowatch/claim",{})["job"])
  self.req("/api/cowatch/complete",{"job_id":self.job,"lease":job["lease"],"status":"done","transcript":"中文测试","segments":[]})
  result=self.req("/api/cowatch/result?device_id=phone");self.assertEqual(result["transcript"],"中文测试");self.assertNotIn("lease",result)
  self.assertFalse((Path(self.tmp.name)/"cowatch"/self.job/"audio.wav").exists())
  self.assertTrue(self.req("/api/cowatch/image?job_id="+self.job).startswith(b"\xff\xd8"))
  with self.assertRaises(urllib.error.HTTPError) as e:self.req("/api/latest")
  self.assertEqual(e.exception.code,404)

 def test_cowatch_survives_new_screenshots_and_does_not_replace_live_slot(self):
  live=b"\xff\xd8"+b"old-live-screen"*20
  self.req("/api/screenshot",live)
  self.req("/api/cowatch/upload",self.packet())
  original=self.req("/api/cowatch/latest?device_id=phone")
  image=self.req(original["image"]["path"])
  self.assertEqual(original["job_id"],self.job)
  self.assertEqual(original["source_app"]["status"],"not_reported_by_client")
  self.assertEqual(original["duration_ms"],1000)
  self.assertTrue(original["audio"]["raw_available"])
  self.assertNotIn("packet_sha256",original)
  self.assertEqual(self.req("/api/latest"),live)
  for i in range(5):
   live=b"\xff\xd8"+("new-live-screen-%s"%i).encode()*20
   self.req("/api/screenshot",live)
  after=self.req("/api/cowatch/latest?device_id=phone")
  self.assertEqual(after,original)
  self.assertEqual(self.req(after["image"]["path"]),image)
  self.assertEqual(self.req("/api/latest"),live)
  self.assertIsNone(self.req("/api/poll?device_id=phone")["command"])

 def test_legacy_copy_is_not_live_and_missing_upload_never_falls_back(self):
  self.req("/api/cowatch/upload",self.packet())
  old=self.req("/api/cowatch/result?device_id=phone")
  root=Path(self.tmp.name)
  (root/"cowatch"/self.job/"manifest.json").unlink() # Pre-fix record format.
  (root/"screenshots"/("peek_"+str(old["uploaded_at_ms"])+".jpg")).write_bytes(b"\xff\xd8"+b"legacy"*20)
  with self.assertRaises(urllib.error.HTTPError) as e:self.req("/api/latest")
  self.assertEqual(e.exception.code,404)
  self.assertTrue(self.req("/api/cowatch/latest?device_id=phone")["image"]["available"])
  for path in ["/api/cowatch/latest?device_id=other","/api/cowatch/image?job_id="+self.job+"&device_id=other"]:
   with self.assertRaises(urllib.error.HTTPError) as e:self.req(path)
   self.assertEqual(e.exception.code,404)
  for path in ["/api/cowatch/latest","/api/cowatch/image?job_id="+self.job]:
   with self.assertRaises(urllib.error.HTTPError) as e:self.req(path,token="wrong")
   self.assertEqual(e.exception.code,403)
  with self.assertRaises(urllib.error.HTTPError):self.req("/api/cowatch/image?job_id=../screenshots")

 def test_source_metadata_and_audio_deleted_after_transcription(self):
  packet=self.packet();src=zipfile.ZipFile(io.BytesIO(packet));out=io.BytesIO()
  with zipfile.ZipFile(out,"w") as z:
   for name in src.namelist():
    raw=src.read(name)
    if name=="manifest.json":
     meta=json.loads(raw);meta["source_app"]={"package_name":"com.example.video","app_name":"Test Player"};raw=json.dumps(meta).encode()
    z.writestr(name,raw)
  self.req("/api/cowatch/upload",out.getvalue())
  r=self.req("/api/cowatch/latest?device_id=phone")
  self.assertEqual(r["source_app"]["app_name"],"Test Player")
  job=self.req("/api/cowatch/claim",{})["job"]
  self.req("/api/cowatch/complete",{"job_id":self.job,"lease":job["lease"],"status":"done","transcript":"test","segments":[]})
  r=self.req("/api/cowatch/latest?device_id=phone")
  self.assertFalse(r["audio"]["raw_available"])
  self.assertEqual(r["audio"]["read_method"],"transcript_and_segments_in_this_result")
 def test_silence_is_not_transcribed_and_auth_required(self):
  packet=self.packet(True)
  with self.assertRaises(urllib.error.HTTPError) as e:self.req("/api/cowatch/upload",packet,token="wrong")
  self.assertEqual(e.exception.code,403)
  self.assertEqual(self.req("/api/cowatch/upload",packet)["status"],"no_audio")
  self.assertIsNone(self.req("/api/cowatch/claim",{})["job"])
 def test_lease_mismatch_and_invalid_zip_rejected(self):
  self.req("/api/cowatch/upload",self.packet());self.req("/api/cowatch/claim",{})
  with self.assertRaises(urllib.error.HTTPError):self.req("/api/cowatch/complete",{"job_id":self.job,"lease":"wrong","status":"done"})
  with self.assertRaises(urllib.error.HTTPError):self.req("/api/cowatch/upload",b"not a zip")
if __name__=="__main__":unittest.main()
