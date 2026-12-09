import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function waitHealthy(url) {
  for (let n=0; n<100; n++) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Service did not start: ${url}`);
}

test("MCP upload → latest_cowatch → peek_screen → same cowatch, different live screen", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "palm-cowatch-test-"));
  const backendPort = await freePort(), mcpPort = await freePort();
  const backend = `http://127.0.0.1:${backendPort}`;
  const env = { ...process.env, LINJIAN_TOKEN: "local-test-only", LINJIAN_DATA_DIR: directory, LINJIAN_DEFAULT_DEVICE: "phone", LINJIAN_URL: backend };
  const python = spawn("python3", ["linjian_server.py"], { cwd: path.resolve("../server"), env: { ...env, PORT: String(backendPort) }, stdio: "ignore" });
  const node = spawn(process.execPath, ["server.js"], { env: { ...env, PORT: String(mcpPort) }, stdio: "ignore" });
  const client = new Client({ name: "cowatch-regression", version: "1" });
  const request = async (route, body) => {
    const response = await fetch(backend+route, { method: body===undefined ? "GET" : "POST", headers: { "X-Auth-Token": env.LINJIAN_TOKEN }, body });
    assert.equal(response.ok, true, await response.clone().text());
    return response;
  };
  try {
    await Promise.all([waitHealthy(backend+"/health"), waitHealthy(`http://127.0.0.1:${mcpPort}/health`)]);
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`)));
    const tools = (await client.listTools()).tools;
    assert.equal(tools.find(t=>t.name==="latest_cowatch").annotations.readOnlyHint, true);
    for (const name of ["latest_screen", "peek_screen"]) assert.match(tools.find(t=>t.name===name).description, /latest_cowatch/);
    const absent = await client.callTool({ name: "latest_cowatch", arguments: { device_id: "phone" } });
    assert.equal(absent.isError, true);
    assert.match(absent.content[0].text, /no_uploaded_clip/);
    assert.equal((await (await request("/api/poll?device_id=phone")).json()).command, null);
    const zip = execFileSync("python3", ["-c", `import io,json,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
 z.writestr('manifest.json',json.dumps({'job_id':'a'*32,'read_id':'aaaaaaaa','session_id':'session-test','device_id':'phone','window_seconds':20,'frames':[{'captured_at_ms':1000},{'captured_at_ms':18000}]}))
 z.writestr('timeline.jpg',b'\\xff\\xd8'+b'fox-contact-sheet'*20)
sys.stdout.buffer.write(b.getvalue())`]);
    await request("/api/cowatch/upload",zip);
    const first = await client.callTool({ name: "latest_cowatch", arguments: { device_id: "phone" } });
    assert.equal(first.isError, false);
    assert.equal(first.structuredContent.job_id, "a".repeat(32));
    assert.equal(first.content[1].type, "image");
    assert.equal((await (await request("/api/poll?device_id=phone")).json()).command, null);
    assert.equal((await (await request("/api/activity/events")).json()).count, 0);
    const pending = client.callTool({ name: "peek_screen", arguments: { wait_seconds: 5 } });
    let command;
    for (let n=0;n<60;n++) {
      command=(await (await request("/api/poll?device_id=phone")).json()).command;
      if(command) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(command.action,"peek");
    const live=Buffer.concat([Buffer.from([255,216]),Buffer.from("minecraft-current-screen".repeat(20))]);
    await request("/api/screenshot",live);
    await request("/api/device/report",JSON.stringify({device_id:"phone",command_id:command.id,ok:true,result:"uploaded"}));
    assert.equal((await pending).isError,false);
    const second=await client.callTool({name:"latest_cowatch",arguments:{device_id:"phone"}});
    assert.deepEqual(second,first);
    const latest=await client.callTool({name:"latest_screen",arguments:{}});
    assert.equal(latest.content[1].data,live.toString("base64"));
    assert.notEqual(latest.content[1].data,second.content[1].data);
    assert.equal((await (await request("/api/poll?device_id=phone")).json()).command,null);
    // No phone polling: timeout must identify a queued command, not blame permissions.
    const unclaimed=await client.callTool({name:"peek_screen",arguments:{wait_seconds:3}});
    assert.equal(unclaimed.isError,true);
    assert.equal(unclaimed.structuredContent.stage,"waiting_for_phone");
    const delayed=(await (await request("/api/poll?device_id=phone")).json()).command;
    assert.equal(unclaimed.structuredContent.command_id,delayed.id);
    await request("/api/device/report",JSON.stringify({device_id:"phone",command_id:delayed.id,ok:true,result:"screenshot requested"}));
    // A phone acknowledgement without an image is still a screenshot timeout.
    const acknowledged=client.callTool({name:"peek_screen",arguments:{wait_seconds:3}});
    let next;
    for(let n=0;n<60;n++) {
      next=(await (await request("/api/poll?device_id=phone")).json()).command;
      if(next)break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(next.action,"peek");
    await request("/api/device/report",JSON.stringify({device_id:"phone",command_id:next.id,ok:true,result:"screenshot requested"}));
    const awaitingImage=await acknowledged;
    assert.equal(awaitingImage.isError,true);
    assert.equal(awaitingImage.structuredContent.command_id,next.id);
    assert.equal(awaitingImage.structuredContent.stage,"waiting_for_image");
    assert.deepEqual(await client.callTool({name:"latest_cowatch",arguments:{device_id:"phone"}}),first);
  } finally {
    await client.close().catch(()=>{});
    python.kill();node.kill();
    await Promise.all([python,node].map(p=>new Promise(resolve=>p.exitCode!==null?resolve():p.once("exit",resolve))));
    await rm(directory,{recursive:true,force:true});
  }
});
