"""NDLOCR-Lite の GPU 実行を別プロセスに隔離する。"""
import os
import sys
from pathlib import Path

gpu = Path(sys.prefix).parent / "ocr-gpu"
if gpu.is_dir():
    sys.path.insert(0, str(gpu))
    if os.name == "nt":
        bins = list((gpu / "nvidia").glob("*/bin"))
        dll_dirs = [os.add_dll_directory(str(folder)) for folder in bins]
        os.environ["PATH"] = os.pathsep.join([*map(str, bins), os.environ["PATH"]])

import onnxruntime as ort
ort.set_default_logger_severity(3)

if "CUDAExecutionProvider" not in ort.get_available_providers():
    sys.exit("CUDA対応のONNX Runtimeがありません")
if hasattr(ort, "preload_dlls"):
    ort.preload_dlls(directory="")


class CudaSession(ort.InferenceSession):
    # DLL不足などで暗黙にCPUへ切り替わった場合も検出する。
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        if "CUDAExecutionProvider" not in self.get_providers():
            raise RuntimeError("CUDAを初期化できませんでした")
        self.disable_fallback()
        print("CUDA 初期化成功", flush=True)


if __name__ == "__main__":
    ort.InferenceSession = CudaSession
    import cli
    cli.main()
