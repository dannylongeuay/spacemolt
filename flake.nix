{
  description = "SpaceMolt bun application";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    { nixpkgs, flake-utils, ... }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
      in
      {
        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            bun
            nodejs_22 # @spacemolt/lib targets Node >= 22; handy for tooling that shells out to node
            biome
          ];
        };

        formatter = pkgs.nixfmt-rfc-style;
      }
    );
}
