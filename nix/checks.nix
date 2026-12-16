{
  pkgs,
  src,
  linked-deps,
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

  pythonSrc = pkgs.lib.fileset.toSource {
    root = ../.;
    fileset = pkgs.lib.fileset.unions [
      ../pyproject.toml
      ../python
    ];
  };

  # Runs a command over the Python workspace with nixpkgs' copy of the tool.
  pythonCheck =
    name: tool: command:
    pkgs.runCommand name { nativeBuildInputs = [ tool ]; } ''
      cd ${pythonSrc}
      ${command}
      touch $out
    '';
in
{
  fmt = denoTask "fmt" "fmt --check";
  lint = denoTask "lint" "lint";
  typecheck = denoTask "typecheck" "check";
  test = denoTask "test" "test";

  ruff-format = pythonCheck "ruff-format" pkgs.ruff "ruff format --check --no-cache";
  ruff-lint = pythonCheck "ruff-lint" pkgs.ruff "ruff check --no-cache";
  # The packages have no dependencies yet, so pyright needs only the interpreter, not uv's venv.
  pyright = pythonCheck "pyright" pkgs.pyright ''
    HOME=$TMPDIR pyright --pythonpath ${pkgs.python312.interpreter}
  '';

  nix-fmt = pkgs.runCommand "nix-fmt" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
    nixfmt --check ${../flake.nix} ${../nix}/*.nix
    touch $out
  '';
}
