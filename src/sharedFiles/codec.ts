/** @file Normalize supported raster files in an isolated worker before sending any image bytes to the controller. */
import {isMainThread,parentPort,workerData} from 'node:worker_threads';
import {imageSize} from 'image-size';
import {encode,decode} from 'jpeg-js';
/** Limit input pixels before decoding, then sample proportionally on white and emit a metadata-free JPEG. */
export function normalizeImage(bytes:Buffer):Buffer {
 const info=imageSize(bytes), {width:w,height:h,type}=info;
 if(!w||!h||w*h>24_000_000||!['jpg','png','gif','webp'].includes(type||''))throw new Error('INVALID_IMAGE');
 let pixels:Uint8Array, width:number,height:number;
 if(type==='gif'){const gif=new (require('omggif').GifReader)(bytes);width=gif.width;height=gif.height;if(width!==w||height!==h)throw new Error('INVALID_IMAGE');pixels=new Uint8Array(w*h*4);gif.decodeAndBlitFrameRGBA(0,pixels);}
 else {const image=type==='jpg'?decode(bytes,{useTArray:true,maxResolutionInMP:24,maxMemoryUsageInMB:220}):type==='png'?require('pngjs').PNG.sync.read(bytes):require('@cwasm/webp').decode(bytes);({width,height,data:pixels}=image);}
 if(width!==w||height!==h||pixels.byteLength!==w*h*4)throw new Error('INVALID_IMAGE');
 const scale=Math.min(1,1000/Math.max(w,h)),dw=Math.max(1,Math.round(w*scale)),dh=Math.max(1,Math.round(h*scale)),data=Buffer.alloc(dw*dh*4);
 for(let y=0;y<dh;y++)for(let x=0;x<dw;x++){const i=(Math.min(h-1,Math.floor((y+.5)*h/dh))*w+Math.min(w-1,Math.floor((x+.5)*w/dw)))*4,j=(y*dw+x)*4,a=pixels[i+3]/255;for(let c=0;c<3;c++)data[j+c]=Math.round(255+(pixels[i+c]-255)*a);data[j+3]=255;}
 return Buffer.from(encode({data,width:dw,height:dh},82).data);
}
if(!isMainThread && workerData?.action==='normalize-share'){try {parentPort!.postMessage(normalizeImage(Buffer.from(workerData.bytes)));}catch{parentPort!.postMessage(null);}}
