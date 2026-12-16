{
  lib,
  stdenv,
  mkShellNoCC,
  deno,
  nixfmt,
  pipewire,
  playerctl,
  python312,
  uv,
  wireplumber,
}:

mkShellNoCC {
  packages = [
    deno
    nixfmt
    pipewire
    playerctl
    python312
    uv
    wireplumber
  ];

  # Nix pins Deno, so its notices of new releases don't apply.
  env.DENO_NO_UPDATE_CHECK = "1";

  # uv manages .venv from uv.lock; Nix provides the interpreter.
  env.UV_PYTHON = python312.interpreter;
  env.UV_PYTHON_DOWNLOADS = "never";

  # Wheels with native code, like sherpa-onnx, link against libstdc++.
  env.LD_LIBRARY_PATH = lib.makeLibraryPath [ stdenv.cc.cc.lib ];

  shellHook = ''
    unset PYTHONPATH
  '';
}
