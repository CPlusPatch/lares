{
  mkShellNoCC,
  deno,
  nixfmt,
  python312,
  uv,
}:

mkShellNoCC {
  packages = [
    deno
    nixfmt
    python312
    uv
  ];

  # Nix pins Deno, so its notices of new releases don't apply.
  env.DENO_NO_UPDATE_CHECK = "1";

  # uv manages .venv from uv.lock; Nix provides the interpreter.
  env.UV_PYTHON = python312.interpreter;
  env.UV_PYTHON_DOWNLOADS = "never";

  shellHook = ''
    unset PYTHONPATH
  '';
}
