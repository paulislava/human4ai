#!/usr/bin/env python3
"""Register an outbound Human4AI voice bridge."""
import sys

sys.dont_write_bytecode = True

from bridge_config import main

if __name__ == "__main__":
    sys.exit(main())
