"""Bounded host and device telemetry sampled from native counters."""
from collections import deque
import math
from pathlib import Path

from host_io import HostIO

JOINTS=('b','s','e','t','r','g')


def finite(value):
    return float(value) if type(value) in (int,float) and math.isfinite(value) else None


def counter_rate(previous,current,seconds):
    """A reset is missing data, not a negative rate or a startup spike."""
    a,b=finite(previous),finite(current)
    return (b-a)/seconds if a is not None and b is not None and b>=a and seconds>0 else None


class SystemStats:
    def __init__(self, data_path):
        self.previous=None
        self.io=HostIO(data_path)

    def read(self):
        result=dict(self.io.read(),cpu_percent=None,ram_percent=None,ram_available_gib=None,
                    swap_used_gib=None,temperatures_c={})
        try:
            ticks=list(map(int,Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
            current=(sum(ticks),ticks[3]+ticks[4])
            if self.previous is not None:
                total=current[0]-self.previous[0];idle=current[1]-self.previous[1]
                if total>0 and 0<=idle<=total:result['cpu_percent']=100*(1-idle/total)
            self.previous=current
            memory={line.split(':')[0]:int(line.split()[1]) for line in Path('/proc/meminfo').read_text().splitlines()}
            result['ram_available_gib']=memory['MemAvailable']/1024**2
            result['swap_used_gib']=(memory['SwapTotal']-memory['SwapFree'])/1024**2
            result['ram_percent']=100*(1-memory['MemAvailable']/memory['MemTotal'])
        except (OSError,ValueError,KeyError,IndexError):pass
        for zone in Path('/sys/class/thermal').glob('thermal_zone*'):
            try:
                name=(zone/'type').read_text().strip()
                if name.lower().startswith(('cpu','gpu','soc')):
                    value=float((zone/'temp').read_text())/1000
                    if math.isfinite(value):result['temperatures_c'][name]=value
            except (OSError,ValueError):continue
        return result


class MetricHistory:
    def __init__(self,size=120):
        self.rows=deque(maxlen=size)
        self.previous=None

    def sample(self,now,monotonic,camera,arms,scene,system):
        counters=dict(capture=camera.get('frames'),publish=camera.get('published_frames'),
                      gaps=camera.get('depth_frame_number_gaps'),**{name:state['packets'] for name,state in arms.items()})
        rates={key:None for key in counters}
        if self.previous is not None:
            dt=monotonic-self.previous[0]
            rates={key:counter_rate(self.previous[1].get(key),value,dt) for key,value in counters.items()}
        self.previous=(monotonic,counters)
        fraction=finite(camera.get('valid_depth_fraction'))
        row=dict(time=now,rates=rates,depth_percent=100*fraction if camera.get('online') and fraction is not None else None,
                 camera_age_s=finite(camera.get('age_s')),depth_gaps_total=camera.get('depth_frame_number_gaps'),
                 point_count=scene.get('points') if scene.get('cloud_status') == 'Live' else None,system=system,arms={})
        for name,state in arms.items():
            live=state.get('online',False);raw=state.get('sample') or {}
            voltage=finite(raw.get('v')) if live else None
            row['arms'][name]=dict(online=live,age_s=max(0,state['age_s']) if state.get('age_s') is not None else None,
                feedback_hz=rates[name],packets=state['packets'],voltage_v=voltage/100 if voltage is not None else None,
                joints_deg={key:math.degrees(raw[key]) if live and finite(raw.get(key)) is not None else None for key in JOINTS})
        self.rows.append(row)
        return row
