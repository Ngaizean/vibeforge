#!/usr/bin/env python3
"""Show every occurrence of keywords in a UTF-8 text file with a little context.

usage: find_texts.py <file> <keyword> [<keyword> ...]

Handy for checking a claim in an archive before quoting it (grep-style regexes on
Chinese text trip over complexity limits in some grep builds).
"""
import sys

path = sys.argv[1]
text = open(path, encoding="utf-8").read()
for keyword in sys.argv[2:]:
    print("== %s x%d" % (keyword, text.count(keyword)))
    start = 0
    while True:
        i = text.find(keyword, start)
        if i < 0:
            break
        print("   ..." + text[max(0, i - 40): i + len(keyword) + 40].replace("\n", "⏎") + "...")
        start = i + len(keyword)
