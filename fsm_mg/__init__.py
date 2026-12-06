"""fsm-mg (Python): two-layer state machine for 8760 h active-power / energy balance (Step 1).

L1 balance layer (time-driven, stateless allocation by dispatch template) +
L2 event layer (event-driven modes G/I/D/B, rules M01-M11, stateful guards).
Design: docs/step1-design.md. Legacy Node.js implementation: branch legacy/node-v1.8.
"""
__version__ = "0.21.0"
