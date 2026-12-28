import { afterEach, expect, it, vi } from "vitest";
import { protectEdits, readPassport } from "@/lib/passportScan";
import {botText,telegramStyles} from "../src/services/channels/messageStyle";

it("styles bot instructions without interpreting traveller text as markup",()=>{
  expect(botText("whatsapp","Final Check")).toBe("*Final Check*");
  const name = "🛫 A_B <example>\n";
  expect(telegramStyles(name+"Passport review needed")).toEqual([
    {type:"bold",offset:name.length,length:"Passport review needed".length},
  ]);
});

afterEach(() => {vi.unstubAllGlobals(); vi.useRealTimers();});
it("keeps corrected fields and a replaced upload while accepting untouched scan fields", () => {
  expect(protectEdits({firstName:"Old", lastName:"Test", passportImageDataUrl:"old"},
    {firstName:"", lastName:"",passportCopyUrl:""}, {firstName:"Updated",lastName:"",passportCopyUrl:"new"}))
    .toEqual({lastName:"Test"});
});
it("returns control for manual entry after a timed out passport scan", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch",vi.fn((_url,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener("abort",()=>reject(new Error("timeout")));
  })));
  const result = readPassport("test","image/jpeg");
  await vi.advanceTimersByTimeAsync(45000);
  expect(await result).toBeNull();
});
it("treats an incomplete or rejected response as a manual scan",async()=>{
  vi.stubGlobal("fetch",vi.fn()
    .mockResolvedValueOnce(Response.json({isAcceptableQuality:true, firstName:"partial"}))
    .mockResolvedValueOnce(Response.json({isAcceptableQuality:false}))
    .mockResolvedValueOnce(new Response("unavailable",{status:503})));
  for(let n=0;n<3;n++) expect(await readPassport("test","image/jpeg")).toBeNull();
});
