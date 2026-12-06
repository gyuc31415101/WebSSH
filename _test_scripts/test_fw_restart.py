# 验证 firewall_action 新增 restart 动作的命令生成：
#   ufw -> disable + enable；firewalld -> systemctl restart；iptables -> 拒绝
# 运行：python _test_scripts/test_fw_restart.py
import os
import sys
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ssh_manager as sm


def run_action(fw_type, action):
    """mock SSH 执行，返回下发的命令列表"""
    cmds = []
    fw = {'installed': True, 'type': fw_type, 'active': True, 'can_toggle': fw_type != 'iptables'}

    def exec_command(c, timeout=30):
        cmds.append(c)
        stdout = mock.MagicMock()
        stdout.channel.recv_exit_status.return_value = 0
        stderr = mock.MagicMock()
        stderr.read.return_value = b''
        return None, stdout, stderr

    client = mock.MagicMock()
    client.exec_command.side_effect = exec_command
    with mock.patch.object(sm, 'get_firewall', return_value=fw), \
         mock.patch.object(sm.pool, 'get_client', return_value=(client, None)), \
         mock.patch.object(sm, '_safe_ports', return_value=[22, 5000]):
        sm.firewall_action(1, action)
    return cmds


# ufw restart：disable + enable，不改规则
c = run_action('ufw', 'restart')
assert c == ['ufw --force disable', 'ufw --force enable'], c
# firewalld restart：直接重启服务
c = run_action('firewalld', 'restart')
assert c == ['systemctl restart firewalld'], c
# iptables：不支持整体启停
try:
    run_action('iptables', 'restart')
    raise AssertionError('iptables restart 应拒绝')
except ValueError as e:
    assert 'iptables' in str(e)
# 原有 enable/disable 不受影响
c = run_action('ufw', 'enable')
assert c[-1] == 'ufw --force enable' and 'ufw allow 22/tcp' in c, c
c = run_action('firewalld', 'disable')
assert c == ['systemctl stop firewalld'], c
print('ALL PASS')