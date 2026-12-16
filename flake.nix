{
  description = "Lares: a household voice assistant";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # `nix fmt` passes no paths, so use the treefmt wrapper that formats the whole tree.
      formatter = forAllSystems (pkgs: pkgs.nixfmt-tree);

      packages = forAllSystems (pkgs: rec {
        deps = pkgs.callPackage ./nix/deps.nix { };
        linked-deps = pkgs.callPackage ./nix/linked-deps.nix { inherit deps; };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.callPackage ./nix/devshell.nix { };
      });

      checks = forAllSystems (
        pkgs:
        import ./nix/checks.nix {
          inherit pkgs;
          src = self;
          inherit (self.packages.${pkgs.stdenv.hostPlatform.system}) linked-deps;
        }
      );
    };
}
