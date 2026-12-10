const VIDEO_LIMIT = 50_000_000;
export async function prepareAgentVideo(file, progress, isCurrent = () => true) {
  if (!file?.size) throw Error('Choose a non-empty video.');
  if (file.size <= VIDEO_LIMIT) return file;
  const Audio = window.AudioContext || window.webkitAudioContext;
  const canvas = document.createElement('canvas');
  if (!window.MediaRecorder || !canvas.captureStream || !Audio) {
    throw Error('This browser cannot compress this video. Choose a video of 50 MB or less, or use a browser with video recording support.');
  }
  const mimeType = ['video/webm;codecs=vp8,opus','video/mp4','video/webm'].find(t=>MediaRecorder.isTypeSupported(t));
  if (!mimeType) throw Error('No compatible video encoder is available. Choose a video of 50 MB or less.');
  for (const fraction of [0.78,0.48]) {
    const media = document.createElement('video');
    media.playsInline = true;
    media.preload = 'auto';
    const url = URL.createObjectURL(file);
    let audio,stream,audioOutput,recorder,timer,frame,cancelMetadata;
    try {
      audio = new Audio();
      const audioReady = Promise.race([audio.resume(), new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Your browser paused media processing. Tap Submit to retry.')),8000);
      })]);
      const source = audio.createMediaElementSource(media);
      audioOutput = audio.createMediaStreamDestination();
      source.connect(audioOutput);
      // Routing only to the recorder preserves the soundtrack without playing it through the speaker.
      await Promise.all([audioReady,new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error('Video preparation timed out. Try another video.')),15000);
        cancelMetadata=()=>clearTimeout(timeout);
        media.onloadeddata=()=>{clearTimeout(timeout);resolve();};
        media.onerror=()=>{clearTimeout(timeout);reject(Error('This video cannot be decoded by your browser.'));};
        media.src=url;
      })]);
      clearTimeout(timer);
      if(!isCurrent() || document.hidden)throw Error('Keep this page open and try again.');
      const duration=media.duration;
      if (!Number.isFinite(duration) || duration<=0 || !media.videoWidth) throw Error('The video duration could not be read. Choose another video.');
      const budget=Math.floor(VIDEO_LIMIT*8*fraction/duration);
      const audioRate=Math.min(64000,Math.floor(budget/4));
      if(budget-audioRate<40000)throw Error('This video is too long to compress reliably. Choose a shorter recording.');
      const side=budget>700000?720:budget>250000?480:320;
      const scale=Math.min(1,side/Math.max(media.videoWidth,media.videoHeight));
      canvas.width=Math.max(2,2*Math.floor(media.videoWidth*scale/2));
      canvas.height=Math.max(2,2*Math.floor(media.videoHeight*scale/2));
      const ctx=canvas.getContext('2d');
      stream=canvas.captureStream(20);
      for(const track of audioOutput.stream.getAudioTracks())stream.addTrack(track);
      recorder=new MediaRecorder(stream,{mimeType,videoBitsPerSecond:Math.min(2400000,budget-audioRate),audioBitsPerSecond:audioRate});
      const chunks=[];
      let bytes=0,overflow=false;
      await new Promise((resolve,reject)=>{
        let advanced=performance.now(),last=-1;
        const abort=msg=>reject(Error(msg));
        media.onerror=()=>abort('The browser could not read the entire video.');
        recorder.onerror=()=>abort('The video encoder stopped. Please retry.');
        recorder.ondataavailable=e=>{
          bytes+=e.data.size;
          if(bytes>VIDEO_LIMIT){overflow=true;if(recorder.state==='recording')recorder.stop();}
          else if(e.data.size)chunks.push(e.data);
        };
        recorder.onstop=()=>overflow || media.ended ? resolve() : abort('Video processing stopped before the end. Please retry.');
        media.onended=()=>{if(recorder.state==='recording')recorder.stop();};
        function draw(){ctx.drawImage(media,0,0,canvas.width,canvas.height);frame=requestAnimationFrame(draw);}
        timer=setInterval(()=>{
          if(!isCurrent() || document.hidden){abort('Video preparation interrupted. Keep this page open and try again.');return;}
          if(last!==media.currentTime){last=media.currentTime;advanced=performance.now();}
          if(performance.now()-advanced>20000){abort('Video preparation stalled. Please retry.');return;}
          progress('Compressing video · '+Math.min(99,Math.floor(100*media.currentTime/duration))+'% · keep this page open');
        },500);
        progress('Compressing video · keep this page open');
        recorder.start(500);
        draw();
        media.play().catch(()=>abort('The browser could not play this video for compression.'));
      });
      if(!overflow && bytes>0 && bytes<=VIDEO_LIMIT){
        const type=recorder.mimeType.split(';')[0];
        return new File(chunks,file.name.replace(/\.[^.]+$/,'')+(type==='video/mp4'?'.mp4':'.webm'),{type,lastModified:file.lastModified});
      }
    } finally {
      cancelMetadata?.();clearInterval(timer);cancelAnimationFrame(frame);
      if(recorder?.state==='recording')recorder.stop();
      media.pause();media.onloadeddata=media.onerror=media.onended=null;
      media.removeAttribute('src');media.load();
      stream?.getTracks().forEach(track=>track.stop());
      audioOutput?.stream.getTracks().forEach(track=>track.stop());
      if(audio && audio.state!=='closed')await audio.close().catch(()=>{});
      URL.revokeObjectURL(url);
    }
  }
  throw Error('The compressed video is still above 50 MB. Choose a shorter recording.');
}

