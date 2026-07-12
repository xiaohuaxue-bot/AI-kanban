# Persistent whisper transcription worker for the kanban.
# Loads the model ONCE at startup (prints "READY ..." to stderr), then loops:
# reads one audio file path per line from stdin, writes one JSON result per line to stdout.
# Run by server.js via the project venv. Model/device/compute configurable via env.
import sys, os, json

# Windows 上 Python stdout 默认 cp936；中文 JSON 会乱码。强制 UTF-8（双保险，配合 PYTHONUTF8）。
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass


# Windows 上 CTranslate2 不会自动找 pip 装的 CUDA 运行库（cublas/cudnn/nvrtc 在
# site-packages/nvidia/*/bin/）。手动把这些 bin 目录注册进 DLL 搜索路径，GPU 才能用。
def _add_nvidia_dlls():
    try:
        import nvidia.cublas
        roots = list(nvidia.cublas.__path__)  # 命名空间包：用 __path__ 而非 __file__
    except Exception:
        return
    for r in roots:
        nvidia_dir = os.path.dirname(r)  # .../site-packages/nvidia
        try:
            subs = os.listdir(nvidia_dir)
        except Exception:
            continue
        for sub in subs:
            bin_dir = os.path.join(nvidia_dir, sub, "bin")
            if os.path.isdir(bin_dir):
                try:
                    os.add_dll_directory(bin_dir)
                except Exception:
                    pass
                os.environ["PATH"] = bin_dir + os.pathsep + os.environ.get("PATH", "")


_add_nvidia_dlls()


def main():
    model_name = os.environ.get("REMOTE_WHISPER_MODEL", "small")
    device = os.environ.get("REMOTE_WHISPER_DEVICE", "cuda")
    compute = os.environ.get("REMOTE_WHISPER_COMPUTE", "float16")
    language = os.environ.get("REMOTE_WHISPER_LANG", "zh")

    try:
        from faster_whisper import WhisperModel
    except Exception as e:
        sys.stderr.write("NO_DEP: " + str(e) + "\n")
        sys.stderr.flush()
        return

    try:
        model = WhisperModel(model_name, device=device, compute_type=compute)
    except Exception as e:
        sys.stderr.write("LOAD_FAIL: " + str(e) + "\n")
        sys.stderr.flush()
        return

    sys.stderr.write("READY model=" + model_name + " device=" + device + " compute=" + compute + "\n")
    sys.stderr.flush()

    for line in sys.stdin:
        p = line.strip()
        if not p:
            continue
        try:
            segments, _info = model.transcribe(p, language=language, vad_filter=True)
            text = "".join(s.text for s in segments).strip()
            sys.stdout.write(json.dumps({"ok": True, "text": text}, ensure_ascii=False) + "\n")
        except Exception as e:
            sys.stdout.write(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
