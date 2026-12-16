{
  lib,
  stdenv,
  autoPatchelfHook,
  python312,
  callPackage,
  pyproject-nix,
  uv2nix,
  pyproject-build-systems,
}:
let
  # `nix flake check path:.` also copies git-ignored files, so leave out bytecode caches.
  # The satellite's contract test reads the protocol's JSON Schema.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.difference (lib.fileset.unions [
      ../pyproject.toml
      ../uv.lock
      ../python
      ../packages/protocol/schemas/endpoint_v1.json
    ]) (lib.fileset.fileFilter (file: lib.hasSuffix ".pyc" file.name) ../python);
  };

  # uv.lock is the source of truth for every dependency version.
  workspace = uv2nix.lib.workspace.loadWorkspace { workspaceRoot = src; };

  pythonSet = (callPackage pyproject-nix.build.packages { python = python312; }).overrideScope (
    lib.composeManyExtensions [
      pyproject-build-systems.overlays.wheel
      (workspace.mkPyprojectOverlay { sourcePreference = "wheel"; })
      sherpaOverlay
    ]
  );

  # sherpa-onnx's wheels need libstdc++, and `_sherpa_onnx` finds `libonnxruntime` from the
  # separate core wheel through `$ORIGIN`, which Nix's split store paths break.
  sherpaOverlay = final: prev: {
    sherpa-onnx-core = prev.sherpa-onnx-core.overrideAttrs (old: {
      nativeBuildInputs = old.nativeBuildInputs ++ [ autoPatchelfHook ];
      buildInputs = (old.buildInputs or [ ]) ++ [ stdenv.cc.cc.lib ];
    });
    sherpa-onnx = prev.sherpa-onnx.overrideAttrs (old: {
      nativeBuildInputs = old.nativeBuildInputs ++ [ autoPatchelfHook ];
      buildInputs = (old.buildInputs or [ ]) ++ [ stdenv.cc.cc.lib ];
      preFixup = ''
        addAutoPatchelfSearchPath ${final.sherpa-onnx-core}/${python312.sitePackages}/sherpa_onnx/lib
      '';
    });
  };
in
# Workspace members, installed non-editable, plus the dev group.
(pythonSet.mkVirtualEnv "lares-python-env" workspace.deps.all).overrideAttrs (old: {
  passthru = old.passthru or { } // {
    inherit src;
  };
})
