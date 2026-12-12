"""Built-in example plug-in: a rule-table supervisor repairing a tilted lift on a simulated target.

``improver`` is the plug-in module named in the profile. ``evaluator`` holds the development checks and is
imported only by the gate. ``target`` simulates the robots. This package imports none of them, so
importing the improver never runs the evaluator.
"""
