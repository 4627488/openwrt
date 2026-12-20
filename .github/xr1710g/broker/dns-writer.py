# SPDX-License-Identifier: Apache-2.0
"""Run in the foreground using the signed-in Cloudflare CLI and pinned router host key."""
import argparse, json, os, re, subprocess, time
from pathlib import Path

def run(*cmd):
    p=subprocess.run(cmd,capture_output=True,encoding='utf-8',timeout=15,check=False)
    if p.returncode: raise RuntimeError(Path(cmd[0]).name+" failed")
    return p.stdout

def remote(s):
    return run("ssh.exe","-o","BatchMode=yes","-o","ConnectTimeout=5","-o","StrictHostKeyChecking=yes",
               "-o","UserKnownHostsFile="+str(known),"root@"+args.host,"cd /tmp/acmebroker-queue || exit 1; "+s)

def cf(*cmd):
    return run('cf.exe','dns','records',*cmd,'-z',args.zone)

def save():
    tmp=db.with_suffix('.new')
    tmp.write_text(json.dumps(records))
    os.replace(tmp,db)

def remove(name,val):
    fqdn='_acme-challenge.'+name
    for r in json.loads(cf('list','--name',fqdn,'--type','TXT')):
        k=r['id']
        if (k in records and re.fullmatch('[a-f0-9]{32}',k) and list(records[k][:2])==[name,val]
            and r['name']==fqdn and r['type']=='TXT' and r['content'].strip('"')==val
            and r.get('comment')=='acme-broker temporary'):
            cf('delete',k,'--force')
            del records[k]
            save()

def process(req):
    name,val,op=req['name'],req['value'],req['action']
    if name not in args.allow or not re.fullmatch('[A-Za-z0-9_-]{43}',val): raise ValueError()
    if op=='cleanup':
        remove(name,val)
    elif op=='present':
        if time.time()-last.get(name,0)<5: raise ValueError()
        last[name]=time.time()
        body=dict(type='TXT',name='_acme-challenge.'+name,content=val,ttl=60,comment='acme-broker temporary')
        rec=json.loads(cf('create','--body',json.dumps(body)))
        if rec['name']!=body['name'] or not re.fullmatch('[a-f0-9]{32}',rec['id']):raise RuntimeError()
        records[rec['id']]=[name,val,time.time()]
        save()
    else: raise ValueError()
    print(op,name,'ok',flush=True)

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--zone',required=True)
    parser.add_argument('--host',required=True)
    parser.add_argument('--allow',action='append',required=True)
    parser.add_argument('--known-hosts',type=Path,required=True)
    parser.add_argument('--seconds',type=int,default=0)
    args=parser.parse_args()
    if any(not re.fullmatch('[a-z0-9.-]+',n) or not n.endswith('.'+args.zone) for n in args.allow):
        raise ValueError('invalid name')
    known=args.known_hosts.resolve(strict=True)
    db=known.with_name('dns-writer-records.json')
    records=json.loads(db.read_text()) if db.exists() else {}
    last={}
    start=time.monotonic()
    while not args.seconds or time.monotonic()-start<args.seconds:
        try:
            for name,val,ts in list(records.values()):
                if name in args.allow and time.time()-ts>900: remove(name,val)
            lines=remote('touch heartbeat; for f in req-*.json; do test -f "$f" || continue; test ! -e "${f%.json}.result" || continue; echo "$f"; cat "$f"; done').splitlines()
            for f,s in zip(lines[::2],lines[1::2]):
                if not re.fullmatch(r'req-[0-9]+\.json',f):continue
                try:
                    process(json.loads(s))
                    result='ok'
                except Exception as e:
                    print(type(e).__name__,'request refused',flush=True)
                    result='error'
                remote(f'if test -f {f}; then printf {result} >{f[:-5]}.result; fi')
        except Exception as e:
            print(type(e).__name__,'retrying',flush=True)
            time.sleep(15)
        time.sleep(4)
    remote('rm -f heartbeat')
