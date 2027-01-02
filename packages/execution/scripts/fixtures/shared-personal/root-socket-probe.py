"""Disposable Linux synthetic fixture ONLY: root binds socket, drops UID/GID before broker exec."""
import grp
import os
import socket
import stat
import sys

node, script, root, path, native, workspace, uid_text, gid_text, *options = sys.argv[1:]
mode = {"enabled": "broker", "disabled": "disabled-broker"}[options[0] if options else "enabled"]
uid, gid = int(uid_text), int(gid_text)
assert os.getuid() == 0 and uid > 0 and gid > 0
assert root.startswith('/tmp/ft-shared-broker.')
assert path.startswith('/run/ft-shared-root-sock.') and path.endswith('/broker.sock')
parent = os.stat(os.path.dirname(path))
assert parent.st_uid == 0 and not parent.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
assert not os.path.lexists(path)
listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
listener.bind(path)
os.chmod(path, 0o600)
listener.listen(64)
os.dup2(listener.fileno(), 3)
os.set_inheritable(3, True)
os.setgroups([gid, grp.getgrnam('docker').gr_gid])
os.setgid(gid)
os.setuid(uid)
os.execve(node,[node,script,mode,root,path,native,workspace,*options[1:]],{'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':root,'LANG':'C.UTF-8'})
