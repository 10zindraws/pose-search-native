"""Checks the pinned Pascal tools environment (run this first).

    python tools/check_gpu.py

Prints the torch version, torch.version.cuda (must be 12.6), the GPU name, asserts that the
build has sm_61 kernels, runs a 1024x1024 FP32 matmul on CUDA and compares it with the CPU.
Then lists the ONNX Runtime providers and runs a tiny FP32 graph on DirectML if available.
"""
import sys

import numpy as np


def check_torch():
    import torch

    print(f"torch {torch.__version__}")
    print(f"torch.version.cuda = {torch.version.cuda}")
    assert torch.__version__.startswith("2.14."), "Use torch 2.14.x (the last prebuilt line with Pascal kernels)"
    assert torch.version.cuda == "12.6", "Install torch from https://download.pytorch.org/whl/cu126"
    assert torch.cuda.is_available(), "CUDA is not available (driver 580 branch installed?)"
    name = torch.cuda.get_device_name(0)
    print(f"GPU 0: {name}  capability {torch.cuda.get_device_capability(0)}")
    arch = torch.cuda.get_arch_list()
    print(f"arch list: {arch}")
    assert "sm_61" in arch, "This torch build has no sm_61 (Pascal) kernels"

    torch.manual_seed(0)
    a = torch.randn(1024, 1024, dtype=torch.float32)
    b = torch.randn(1024, 1024, dtype=torch.float32)
    cpu = a @ b
    gpu = (a.cuda() @ b.cuda()).cpu()
    torch.cuda.synchronize()
    err = (gpu - cpu).abs().max().item()
    rel = err / cpu.abs().max().item()
    print(f"FP32 matmul 1024x1024: max |gpu - cpu| = {err:.3e} (relative {rel:.3e})")
    assert rel < 1e-5, "GPU and CPU FP32 results differ too much"


def check_onnxruntime():
    import onnxruntime as ort

    providers = ort.get_available_providers()
    print(f"onnxruntime {ort.__version__}: {providers}")
    if "DmlExecutionProvider" not in providers:
        print("  DirectML provider not available (install onnxruntime-directml on Windows).")
        return
    try:
        import onnx
        from onnx import TensorProto, helper
    except ImportError:
        print("  onnx not installed; skipping the DirectML run.")
        return
    x = helper.make_tensor_value_info("x", TensorProto.FLOAT, [256, 256])
    y = helper.make_tensor_value_info("y", TensorProto.FLOAT, [256, 256])
    graph = helper.make_graph([helper.make_node("MatMul", ["x", "x"], ["y"])], "mm", [x], [y])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    data = np.random.default_rng(0).standard_normal((256, 256)).astype(np.float32)
    sess = ort.InferenceSession(model.SerializeToString(), providers=["DmlExecutionProvider"])
    out = sess.run(None, {"x": data})[0]
    err = np.abs(out - data @ data).max()
    print(f"  DirectML FP32 MatMul max error {err:.3e} on {sess.get_providers()}")


if __name__ == "__main__":
    try:
        check_torch()
    except AssertionError as e:
        print("FAIL:", e)
        sys.exit(1)
    check_onnxruntime()
    print("OK")
