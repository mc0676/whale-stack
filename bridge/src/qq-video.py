"""Fetch a fresh OneBot media URL and decode only in a networkless transient unit."""
import http.client, inspect, ipaddress, json, socket, subprocess, sys
from urllib.parse import urlsplit


def decode():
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
        # Seek to six evenly spaced positions instead of decoding the entire file.
        cmd = ['/usr/bin/ffmpeg', '-nostdin', '-v', 'error', '-filter_complex_threads', '1']
        filters = []
        for i in range(6):
            cmd.extend([*flags, '-threads','1', '-ss',str(duration*(i+.5)/6), '-i',source])
            filters.append(f'[{i}:v:0]trim=end_frame=1,setpts=PTS-STARTPTS,scale=384:256:force_original_aspect_ratio=decrease,pad=384:256:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[f{i}]')
        filters.append('[f0][f1][f2][f3][f4][f5]xstack=inputs=6:layout=0_0|384_0|768_0|0_256|384_256|768_256[out]')
        cmd.extend(['-filter_complex',';'.join(filters),'-map','[out]','-frames:v','1','-threads','1',
                    '-q:v','7','-c:v','mjpeg','-f','image2pipe','pipe:1'])
        jpeg = subprocess.check_output(cmd,timeout=16)
        if len(jpeg)>175000 or not jpeg.startswith(b'\xff\xd8'):
            raise ValueError()
        print(json.dumps({'duration':round(duration,2),'jpeg':base64.b64encode(jpeg).decode()}))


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
    cmd = ['/usr/bin/systemd-run','--wait','--quiet','--collect','--pipe']
    for prop in ['DynamicUser=yes','PrivateTmp=yes','PrivateNetwork=yes','PrivateDevices=yes',
                 'ProtectSystem=strict','ProtectHome=yes','NoNewPrivileges=yes','MemoryMax=640M',
                 'TasksMax=80','CPUQuota=150%','RuntimeMaxSec=25','LimitFSIZE=70000000','UMask=0077']:
        cmd.extend(['-p',prop])
    cmd.extend(['/usr/bin/python3','-I','-c',inspect.getsource(decode)+'\ndecode()'])
    result=subprocess.run(cmd,input=clip,capture_output=True,timeout=30)
    if result.returncode:
        return {'error':'video_decode_failed'}
    return json.loads(result.stdout)


if __name__=='__main__':
    try:print(json.dumps(main()))
    except Exception:print(json.dumps({'error':'video_unavailable'}))
