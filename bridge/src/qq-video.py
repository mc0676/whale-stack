"""Fetch a fresh OneBot media URL and decode only in a networkless transient unit."""
import http.client, inspect, ipaddress, json, socket, subprocess, sys
from urllib.parse import urlsplit


def decode(planner, mode, at):
    import base64, json, math, shutil, subprocess, sys, tempfile
    with tempfile.TemporaryDirectory() as directory:
        source = directory + '/clip'
        with open(source, 'wb') as f:
            shutil.copyfileobj(sys.stdin.buffer, f)
        flags = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm']
        duration = float(subprocess.check_output(['/usr/bin/ffprobe', *flags,
            '-show_entries', 'format=duration', '-of', 'csv=p=0', source], timeout=5))
        if not math.isfinite(duration) or not 0 < duration <= 1200:
            print(json.dumps({'error':'unsupported_duration'}))
            return
        # Run the deployed Bili framePlan with numeric metadata only, inside the same sandbox.
        script=planner+'\nconsole.log(JSON.stringify(framePlan(...JSON.parse(process.argv[1]))))'
        if at is not None and not 0 <= at < duration:
            print(json.dumps({'error':'invalid_timestamp','duration':duration}))
            return
        plan=json.loads(subprocess.check_output(['/usr/bin/node','--input-type=module','-e',
            script,json.dumps([duration,mode,at])],timeout=3))
        for view in plan:
            times=view['times']
            cmd=['/usr/bin/ffmpeg','-nostdin','-v','error','-filter_complex_threads','1']
            filters=[]
            for i,t in enumerate(times):
                cmd.extend([*flags,'-threads','1','-ss',str(t),'-i',source])
                size='960:640' if len(times)==1 else '384:256'
                filters.append(f'[{i}:v:0]trim=end_frame=1,setpts=PTS-STARTPTS,scale={size}:force_original_aspect_ratio=decrease,pad={size}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[f{i}]')
            if len(times)==9:
                layout='|'.join(f'{i%3*384}_{i//3*256}' for i in range(9))
                filters.append(''.join(f'[f{i}]' for i in range(9))+'xstack=inputs=9:shortest=1:layout='+layout+'[out]')
            cmd.extend(['-filter_complex',';'.join(filters),'-map','[out]' if len(times)==9 else '[f0]',
                        '-frames:v','1','-threads','1','-q:v','7','-c:v','mjpeg','-f','image2pipe','pipe:1'])
            jpeg=subprocess.check_output(cmd,timeout=16)
            if len(jpeg)>300000 or not jpeg.startswith(b'\xff\xd8'):
                raise ValueError()
            view['jpeg']=base64.b64encode(jpeg).decode()
        print(json.dumps({'duration':duration,'sheets':plan}))

def render(clip,mode,at,planner):
    cmd = ['/usr/bin/systemd-run','--wait','--quiet','--collect','--pipe']
    for prop in ['DynamicUser=yes','PrivateTmp=yes','PrivateNetwork=yes','PrivateDevices=yes',
                 'ProtectSystem=strict','ProtectHome=yes','NoNewPrivileges=yes','MemoryMax=640M',
                 'TasksMax=80','CPUQuota=150%','RuntimeMaxSec=25','LimitFSIZE=70000000','UMask=0077']:
        cmd.extend(['-p',prop])
    cmd.extend(['/usr/bin/python3','-I','-c',inspect.getsource(decode)+'\ndecode(*'+repr((planner,mode,at))+')'])
    result=subprocess.run(cmd,input=clip,capture_output=True,timeout=30)
    if result.returncode:
        return {'error':'video_decode_failed'}
    return json.loads(result.stdout)


def main():
    data = json.load(sys.stdin)
    url = urlsplit(data['url'])
    host = url.hostname or ''
    if (url.scheme not in ('http','https') or url.username is not None or url.password is not None
            or url.port not in (None, 443 if url.scheme=='https' else 80)
            or not (host.endswith(('.qq.com','.qpic.cn','.gtimg.cn')) or
                    (data['native'] and ipaddress.ip_address(host).is_global))):
        raise ValueError()
    ips = [ipaddress.ip_address(row[4][0]) for row in socket.getaddrinfo(host,443,socket.AF_INET,socket.SOCK_STREAM)]
    if not ips or not all(ip.is_global and not ip.is_multicast and not ip.is_reserved for ip in ips):
        raise ValueError()
    cls = http.client.HTTPSConnection if url.scheme=='https' else http.client.HTTPConnection
    conn = cls(host,timeout=9)
    conn._create_connection = lambda address,*a,**kw:socket.create_connection((str(ips[0]),address[1]),*a,**kw)
    conn.request('GET',(url.path or '/')+('?' + url.query if url.query else ''))
    response = conn.getresponse()
    if response.status!=200:
        return {'error':'download_failed'}
    limit = 64*1024*1024
    clip = response.read(limit+1)
    conn.close()
    if len(clip)>limit:
        return {'error':'video_too_large'}
    with open('/opt/whale-bili/frame-plan.mjs',encoding='utf8') as f:
        return render(clip,data['mode'],data.get('at'),f.read())


if __name__=='__main__':
    try:print(json.dumps(main()))
    except Exception:print(json.dumps({'error':'video_unavailable'}))
