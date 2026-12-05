"""Shared tile-archive constants (kept free of heavy imports so population.py and tiles.py can share them)."""

# City PMTiles stop at zoom 12; MapLibre overzooms beyond it. Streets at z12 are encoded at
# 8192 extent (-d13), the same ground precision the former z13 tiles had, and are never dropped.
TILE_MAXZOOM = 12
