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
  self.assertTrue(self.req("/api/latest").startswith(b"\xff\xd8"))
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
