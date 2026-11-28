from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'src'))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "web"))
from host_io import HostIO


class RatesTest(unittest.TestCase):
    def test_interfaces_and_resets_start_a_new_baseline(self):
        sample = HostIO('/').rate
        self.assertEqual(sample('net','wlan0',(100,200),1), [None,None])
        self.assertEqual(sample('net','wlan0',(104,220),3), [2,10])
        self.assertEqual(sample('net','eth0',(1000,1),4), [None,None])
        self.assertEqual(sample('net','eth0',(0,3),5), [None,2])
        self.assertEqual(sample('net',None,(None,None),6), [None,None])

if __name__=='__main__':
    unittest.main()
