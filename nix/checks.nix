{
  pkgs,
  src,
  linked-deps,
  python-env,
}:
let
  # Runs a deno.json task in a read-only copy of the source and its vendored dependencies, so a
  # task that tries to write there fails loudly.
  denoTask =
    name: task:
    pkgs.runCommand name { nativeBuildInputs = [ pkgs.deno ]; } ''
      export DENO_DIR="$TMPDIR/deno" DENO_NO_UPDATE_CHECK=1
      cp -r --no-preserve=mode ${src} "$TMPDIR/lares"
      cp -r --no-preserve=mode ${linked-deps}/vendor ${linked-deps}/node_modules "$TMPDIR/lares/"
      chmod -R a-w "$TMPDIR/lares"
      cd "$TMPDIR/lares"
      timeout --kill-after=10 600 deno task ${task}
      touch $out
    '';

  # Runs a command over a writable copy of the Python workspace with the tools of the uv.lock venv.
  pythonCheck =
    name: command:
    pkgs.runCommand name { nativeBuildInputs = [ python-env ]; } ''
      cp -r --no-preserve=mode ${python-env.src} "$TMPDIR/lares"
      cd "$TMPDIR/lares"
      export HOME="$TMPDIR"
      ${command}
      touch $out
    '';
in
{
  fmt = denoTask "fmt" "fmt --check";
  lint = denoTask "lint" "lint";
  typecheck = denoTask "typecheck" "check";
  test = denoTask "test" "test";

  ruff-format = pythonCheck "ruff-format" "ruff format --check --no-cache";
  ruff-lint = pythonCheck "ruff-lint" "ruff check --no-cache";
  # The PyPI pyright downloads its Node package at runtime, so use nixpkgs' pyright with the venv's
  # interpreter and packages.
  pyright = pythonCheck "pyright" "${pkgs.lib.getExe pkgs.pyright} --pythonpath ${python-env}/bin/python";
  pytest = pythonCheck "pytest" "timeout --kill-after=10 600 pytest";

  nix-fmt = pkgs.runCommand "nix-fmt" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
    nixfmt --check ${../flake.nix} ${../nix}/*.nix
    touch $out
  '';
}
