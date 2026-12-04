"""Locally commissioned, deadman-supervised ROS 2 MoveIt transport for a single RoArm.

Importing this module neither loads ROS nor opens devices. Only an operator's station process
constructs this adapter. Every execution consumes exactly one freshly acquired observation.
"""
from threading import Lock, Thread
import math
import time

from .station_motion import (commissioned, check_action, jaw_target, policy_tool_offset, target_pose,
                             trajectory_points, verify_initial_joints)


def _stamp(msg):
    return msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9


def _within(a, b, limit):
    return len(a) == len(b) and all(math.isfinite(x) and abs(x-y) <= limit for x, y in zip(a, b))


class RosStation:
    def __init__(self, commissioning, package):
        commissioned(commissioning, package)
        import rclpy
        from control_msgs.action import GripperCommand
        from geometry_msgs.msg import Pose
        from moveit_msgs.action import ExecuteTrajectory
        from moveit_msgs.msg import PlanningSceneComponents, RobotState
        from moveit_msgs.srv import GetCartesianPath, GetPlanningScene, GetStateValidity
        from rclpy.action import ActionClient
        from rclpy.context import Context
        from rclpy.executors import SingleThreadedExecutor
        from rclpy.qos import qos_profile_sensor_data
        from rclpy.time import Time
        from realsense2_camera_msgs.srv import DeviceInfo
        from sensor_msgs.msg import CameraInfo, Image, JointState
        from std_msgs.msg import Bool
        from tf2_ros import Buffer, TransformListener

        self.cfg, self.package, self.limits = commissioning, package, package["limits"]
        self.lock = Lock()
        self.latest = {}
        self.deadman_epoch = 0
        self.saw_release = False
        self.active = None
        self.pending_ack = None
        self.cancel_response = None
        self.cancel_error = None
        self.last_observation = None
        self.last_frame_time = 0
        self.closed = False
        self.ros_time, self.pose_msg, self.state_msg = Time, Pose, RobotState
        self.scene_flags = PlanningSceneComponents
        self.context = Context()
        self.node = self.executor = self.thread = None
        rclpy.init(args=[], context=self.context)
        try:
            self.node = rclpy.create_node("dozo_physical_trial", namespace=commissioning["namespace"],
                                          context=self.context, use_global_arguments=False)
            if self.node.get_parameter("use_sim_time").value:
                raise ValueError("Physical feedback requires a synchronized wall clock.")
            self.buffer = Buffer()
            self.listener = TransformListener(self.buffer, self.node, spin_thread=False)
            self.services = {}
            for name, message in (("camera_info_service", DeviceInfo), ("cartesian_service", GetCartesianPath),
                                  ("planning_scene_service", GetPlanningScene), ("validity_service", GetStateValidity)):
                self.services[name] = (self.node.create_client(message, commissioning[name]), message.Request)
            self.actions = {}
            for name, message in (("trajectory_action", ExecuteTrajectory), ("gripper_action", GripperCommand)):
                self.actions[name] = (ActionClient(self.node, message, commissioning[name]), message.Goal)
            for topic, message in (("rgb_topic", Image), ("camera_info_topic", CameraInfo),
                                   ("measured_joints_topic", JointState), ("deadman_topic", Bool)):
                self.node.create_subscription(message, commissioning[topic],
                                              lambda msg, key=topic: self._received(key, msg), qos_profile_sensor_data)
            self.executor = SingleThreadedExecutor(context=self.context)
            self.executor.add_node(self.node)
            self.thread = Thread(target=self.executor.spin, daemon=True)
            self.thread.start()
        except BaseException:
            self.close()
            raise

    def _received(self, name, msg):
        now = time.monotonic()
        with self.lock:
            if name == "deadman_topic":
                old = self.latest.get(name)
                if old and now-old[1] > self.cfg["deadman_timeout_s"]:
                    self.saw_release = False
                    self.deadman_epoch += 1
                if not msg.data:
                    self.saw_release = True
                    self.deadman_epoch += 1
            self.latest[name] = (msg, now)

    def _operator(self, epoch=None):
        with self.lock:
            packet = self.latest.get("deadman_topic")
            if (not packet or not packet[0].data or not self.saw_release
                    or time.monotonic()-packet[1] > self.cfg["deadman_timeout_s"]
                    or epoch is not None and epoch != self.deadman_epoch):
                raise RuntimeError("The physical deadman was released, stale, or has not been pressed after a release.")
            return self.deadman_epoch

    def _fresh(self, topic, age):
        with self.lock:
            packet = self.latest.get(topic)
        if not packet or time.monotonic()-packet[1] > age or not 0 <= time.time()-_stamp(packet[0]) <= age:
            raise RuntimeError("Missing or stale physical station input: " + topic)
        return packet[0]

    def _feedback(self):
        msg = self._fresh("measured_joints_topic", self.cfg["feedback_max_age_s"])
        if len(set(msg.name)) != len(msg.name) or len(msg.name) != len(msg.position):
            raise RuntimeError("Invalid measured joint feedback.")
        mapping = dict(zip(msg.name, msg.position))
        values = [mapping.get(k, math.nan) for k in self.cfg["joint_names"]]
        if any(not lo <= x <= hi for x,(lo,hi) in zip(values,self.cfg["joint_limits_rad"])):
            raise RuntimeError("Measured joint state is missing or exceeds commissioned limits.")
        return msg, values

    def _publishers(self):
        for topic, allowed in (("deadman_topic", "deadman_publisher"), ("measured_joints_topic", "measured_joints_publisher")):
            name = self.node.resolve_topic_name(self.cfg[topic])
            infos = self.node.get_publishers_info_by_topic(name)
            if len(infos) != 1 or infos[0].node_namespace.rstrip("/") + "/" + infos[0].node_name != self.cfg[allowed]:
                raise RuntimeError("Unexpected physical ROS publisher for " + name)

    def _guard(self, epoch):
        if self.closed:
            raise RuntimeError("Station closed.")
        self._operator(epoch)
        self._feedback()
        self._fresh("rgb_topic", self.limits["max_observation_age_s"])

    def _wait(self, future, deadline, epoch):
        while True:
            self._guard(epoch)
            if time.monotonic() >= deadline:
                raise TimeoutError("Physical ROS request exceeded the control deadline.")
            if future.done():
                return future.result()
            time.sleep(0.01)

    def _call(self, name, request, deadline, epoch):
        client, _ = self.services[name]
        if not client.service_is_ready():
            raise RuntimeError("Commissioned ROS service unavailable: " + name)
        return self._wait(client.call_async(request), deadline, epoch)

    def _transform(self, child, *, static_allowed, parent=None, fixed_only=False):
        import numpy as np
        from scipy.spatial.transform import Rotation
        from tf2_ros import TransformException
        parent = parent or self.cfg["base_frame"]
        try:
            tf = self.buffer.lookup_transform(parent, child, self.ros_time())
        except TransformException as exc:
            raise RuntimeError("Waiting for commissioned TF: " + child) from exc
        age = time.time() - _stamp(tf)
        if (tf.child_frame_id != child or tf.header.frame_id != parent or (fixed_only and _stamp(tf) != 0)
                or not (static_allowed and _stamp(tf) == 0 or 0 <= age <= self.cfg["feedback_max_age_s"])):
            raise RuntimeError("Missing, stale or incorrectly bound TF for " + child)
        if not static_allowed:
            self.tcp_sample_unix_s = _stamp(tf)
        p, q = tf.transform.translation, tf.transform.rotation
        result = np.eye(4)
        quat = [q.x,q.y,q.z,q.w]
        if not np.all(np.isfinite(quat)) or not math.isclose(np.linalg.norm(quat), 1.0, abs_tol=0.0001):
            raise RuntimeError("Invalid physical TF quaternion.")
        result[:3,:3] = Rotation.from_quat(quat).as_matrix()
        result[:3,3] = [p.x,p.y,p.z]
        if not np.isfinite(result).all():
            raise RuntimeError("Invalid physical TF position.")
        return result

    def _registration(self, deadline, epoch):
        import numpy as np
        from scipy.spatial.transform import Rotation
        self._publishers()
        mount = self._transform(self.cfg["tcp_frame"], parent=self.cfg["policy_parent_frame"],
                                static_allowed=True, fixed_only=True)
        self.policy_from_driver = policy_tool_offset(self.package["policy_tcp"], self.cfg, mount)
        _, request = self.services["camera_info_service"]
        identity = self._call("camera_info_service", request(), deadline, epoch)
        if identity.serial_number != self.cfg["camera_serial"]:
            raise RuntimeError("RealSense camera serial differs from the accepted calibration.")
        frame = self._transform(self.cfg["optical_frame"], static_allowed=True)
        expected = np.asarray(self.package["driver_base_from_color"])
        error = Rotation.from_matrix(expected[:3,:3].T @ frame[:3,:3]).magnitude()
        if (np.linalg.norm(frame[:3,3]-expected[:3,3]) > self.cfg["camera_tf_tolerance_m"]
                or error > self.cfg["camera_tf_tolerance_rad"]):
            raise RuntimeError("Live camera transform differs from the accepted calibration.")
        _, request = self.services["planning_scene_service"]
        query = request()
        query.components.components = self.scene_flags.SCENE_SETTINGS | self.scene_flags.WORLD_OBJECT_NAMES
        scene = self._call("planning_scene_service", query, deadline, epoch).scene
        if (scene.name != self.package["scene_id"]
                or not set(self.cfg["collision_objects"]) <= {o.id for o in scene.world.collision_objects}):
            raise RuntimeError("Load and commission the handover's physical planning scene and obstacles first.")

    def observe(self):
        # A newly created DDS participant must discover its peers and receive an actual
        # deadman release/press. This read-only wait cannot start a planner or a controller.
        deadline = time.monotonic() + (self.limits["control_timeout_s"] if self.last_frame_time
                                       else self.cfg["startup_timeout_s"])
        last = None
        while not self.closed and time.monotonic() < deadline:
            try:
                epoch = self._operator()
                if not all(client.service_is_ready() for client, _ in self.services.values()):
                    raise RuntimeError("Waiting for commissioned ROS services.")
                return self._observation(deadline, epoch)
            except RuntimeError as exc:
                last = exc
                time.sleep(0.03)
        raise TimeoutError(f"No usable physical observation: {last}")

    def _observation(self, deadline, epoch):
        import numpy as np
        from PIL import Image
        self._registration(deadline, epoch)
        rgb = self._fresh("rgb_topic", self.cfg["feedback_max_age_s"])
        info = self._fresh("camera_info_topic", self.cfg["feedback_max_age_s"])
        joints, values = self._feedback()
        base_from_driver = self._transform(self.cfg["tcp_frame"], static_allowed=False)
        tf = base_from_driver @ np.linalg.inv(self.policy_from_driver)
        stamp = _stamp(rgb)
        if stamp <= self.last_frame_time or any(abs(_stamp(msg)-stamp) > self.cfg["sync_tolerance_s"] for msg in (info, joints)):
            raise RuntimeError("Physical RGB, camera calibration and joint feedback must be fresh and paired.")
        h, w, channels = self.package["camera_shape"]
        if (rgb.header.frame_id != self.cfg["optical_frame"] or info.header.frame_id != self.cfg["optical_frame"]
                or (rgb.height,rgb.width,info.height,info.width,channels) != (h,w,h,w,3)
                or rgb.encoding not in ("rgb8","bgr8") or rgb.step < 3*w or len(rgb.data) != rgb.step*h):
            raise ValueError("Unexpected rectified RGB dimensions, optical frame or pixel encoding.")
        k = np.asarray(info.p).reshape(3,4)
        if (not np.allclose(k[:,:3], self.package["intrinsics"], atol=self.cfg["intrinsic_tolerance_px"], rtol=0)
                or not np.allclose(k[:,3], 0) or not np.allclose(np.asarray(info.r).reshape(3,3), np.eye(3), atol=1e-6)):
            raise ValueError("Rectified CameraInfo projection differs from the handover intrinsics.")
        if self.last_frame_time == 0:
            verify_initial_joints(self.cfg, self.package["policy_initial_state"], values)
        pixels = np.frombuffer(rgb.data, np.uint8).reshape(h,rgb.step)[:,:3*w].reshape(h,w,3)
        if rgb.encoding == "bgr8":
            pixels = pixels[:,:,::-1]
        self.last_frame_time = stamp
        self.last_observation = dict(sample_unix_s=stamp, rgb=Image.fromarray(pixels.copy()),
                                     joints_rad=values, tcp_base=tf.tolist(), deadman_epoch=epoch)
        tcp_stamp = getattr(self, "tcp_sample_unix_s", None)
        if tcp_stamp is not None:
            self.last_observation.update(tcp_unix_s=tcp_stamp, sync_tolerance_s=self.cfg["sync_tolerance_s"])
        return self.last_observation

    def _state(self, angles):
        state = self.state_msg()
        state.is_diff = True
        state.joint_state.name = self.cfg["joint_names"]
        state.joint_state.position = angles
        return state

    def _goal(self, name, goal, deadline, epoch):
        client, _ = self.actions[name]
        self._guard(epoch)
        if not client.server_is_ready():
            raise RuntimeError("Commissioned ROS action unavailable: " + name)
        pending = client.send_goal_async(goal)
        handle = None
        try:
            handle = self._wait(pending, deadline, epoch)
            if not handle.accepted:
                raise RuntimeError("Controller refused the physical action.")
            self.active = handle
            response = self._wait(handle.get_result_async(), deadline, epoch)
            # action_msgs/GoalStatus.STATUS_SUCCEEDED is 4.
            if response.status != 4:
                raise RuntimeError("Physical controller reported a non-success terminal state.")
            return response.result
        except BaseException:
            if handle is not None and handle.accepted:
                try:
                    self.cancel_response = handle.cancel_goal_async()
                except Exception as exc:
                    self.cancel_error = exc
            elif handle is None:
                # An interrupted acknowledgement can arrive after the deadline.
                # Cancel the goal on acknowledgement; never submit it a second time.
                self.pending_ack = pending
                pending.add_done_callback(self._cancel_late)
            raise
        finally:
            self.active = None

    def _cancel_late(self, future):
        # A Future can be done before its executor callback runs. The shutdown thread
        # can also drain it here. Exactly one caller cancels the accepted goal.
        with self.lock:
            if self.pending_ack is not future:
                return
            self.pending_ack = None
            try:
                handle = future.result()
                if handle and handle.accepted:
                    self.cancel_response = handle.cancel_goal_async()
            except Exception as exc:
                self.cancel_error = exc

    def _after(self, after, desired, deadline, epoch, *, jaw_stalled=False):
        while time.monotonic() < deadline:
            self._guard(epoch)
            msg, actual = self._feedback()
            count = 5 if jaw_stalled else 6
            if _stamp(msg) > after and _within(actual[:count], desired[:count], self.cfg["joint_tolerance_rad"]):
                return actual
            time.sleep(0.01)
        raise TimeoutError("No fresh encoder confirmation for the requested joint positions.")

    def execute(self, observation, approved_action, package):
        if observation is not self.last_observation or observation is None or package != self.package:
            raise ValueError("Physical actions require this station's latest single-use observation and handover.")
        self.last_observation = None
        self.acknowledged_target_rad = None
        check_action(approved_action, self.limits)
        epoch = observation["deadman_epoch"]
        deadline = time.monotonic() + self.limits["control_timeout_s"]
        expiry = observation["sample_unix_s"] + self.limits["max_observation_age_s"]
        self._guard(epoch)
        if not 0 <= time.time()-observation["sample_unix_s"] <= self.limits["max_observation_age_s"]:
            raise RuntimeError("Model inference outlived the physical observation.")
        self._registration(deadline, epoch)
        _, before = self._feedback()
        if not _within(before, observation["joints_rad"], self.cfg["joint_tolerance_rad"]):
            raise RuntimeError("Arm moved during model inference.")
        target = list(before)
        if any(approved_action[:6]):
            _, factory = self.services["cartesian_service"]
            req = factory()
            req.header.frame_id, req.group_name, req.link_name = self.cfg["base_frame"], self.cfg["arm_group"], self.cfg["tcp_frame"]
            req.start_state = self._state(before)
            req.max_step, req.avoid_collisions = self.cfg["planning_step_m"], True
            pos, quat = target_pose(observation["tcp_base"], approved_action, package["world_from_base"],
                                    self.policy_from_driver)
            pose = self.pose_msg()
            pose.position.x, pose.position.y, pose.position.z = map(float, pos)
            pose.orientation.x, pose.orientation.y, pose.orientation.z, pose.orientation.w = map(float, quat)
            req.waypoints = [pose]
            if hasattr(req, "revolute_jump_threshold"):
                req.revolute_jump_threshold = self.limits["max_joint_step_rad"]
            answer = self._call("cartesian_service", req, deadline, epoch)
            if answer.error_code.val != 1 or not math.isclose(answer.fraction, 1., abs_tol=1e-8):
                raise RuntimeError("MoveIt requires a complete collision-free Cartesian solution.")
            target[:5] = trajectory_points(answer.solution, before, self.cfg, self.limits)
        jaw = jaw_target(self.cfg, self.limits, before[5], approved_action[-1])
        n = math.ceil(abs(jaw-before[5])/self.cfg["jaw_validation_step_rad"])
        for i in range(1,n+1):
            _, factory = self.services["validity_service"]
            req = factory()
            req.group_name = ""  # Check the whole robot, including other links beside the jaw.
            req.robot_state = self._state([*target[:5], before[5] + (jaw-before[5])*i/n])
            if not self._call("validity_service", req, deadline, epoch).valid:
                raise RuntimeError("MoveIt state validity rejected the gripper path.")
        if time.time() > expiry or not _within(self._feedback()[1], before, self.cfg["joint_tolerance_rad"]):
            raise RuntimeError("The original observation or planning start state is no longer current.")
        if any(approved_action[:6]):
            _, factory = self.actions["trajectory_action"]
            goal = factory()
            goal.trajectory = answer.solution
            goal.controllers = [self.cfg["arm_controller"]]
            if self._goal("trajectory_action", goal, deadline, epoch).error_code.val != 1:
                raise RuntimeError("MoveIt trajectory execution failed.")
            self._after(time.time(), target, deadline, epoch)
        stalled = False
        if abs(jaw-before[5]) > self.cfg["joint_tolerance_rad"]:
            if time.time() > expiry:
                raise RuntimeError("The approved observation expired before the physical jaw phase.")
            _, factory = self.actions["gripper_action"]
            goal = factory()
            goal.command.position, goal.command.max_effort = jaw, self.cfg["gripper_max_effort"]
            result = self._goal("gripper_action", goal, deadline, epoch)
            stalled = bool(result.stalled) and approved_action[-1] == 1
            if not (result.reached_goal or stalled):
                raise RuntimeError("Physical gripper did not confirm completion.")
            target[5] = jaw
        actual = self._after(time.time(), target, deadline, epoch, jaw_stalled=stalled)
        tol = self.cfg["joint_tolerance_rad"]
        if not min(before[5], jaw)-tol <= actual[5] <= max(before[5], jaw)+tol:
            raise RuntimeError("Measured jaw displacement left the approved direction or envelope.")
        self.acknowledged_target_rad = list(target)
        return actual

    def _await_cancellation(self):
        if self.active is not None:
            self.cancel_response = self.active.cancel_goal_async()
        with self.lock:
            ack = self.pending_ack
        if ack is not None:
            cutoff = time.monotonic() + self.limits["control_timeout_s"]
            while not ack.done() and time.monotonic() < cutoff:
                time.sleep(0.01)
            if not ack.done():
                raise RuntimeError("Controller acceptance remains unknown. Operate the independent physical stop.")
            self._cancel_late(ack)
        with self.lock:
            cancel = self.cancel_response
            error = self.cancel_error
        if error:
            raise RuntimeError("Controller cancellation failed. Operate the independent physical stop.") from error
        if cancel is not None:
            cutoff = time.monotonic() + self.limits["control_timeout_s"]
            while not cancel.done() and time.monotonic() < cutoff:
                time.sleep(0.01)
            if not cancel.done() or cancel.result().return_code != 0 or not cancel.result().goals_canceling:
                raise RuntimeError("Controller cancellation is unconfirmed. Operate the independent physical stop.")

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self._await_cancellation()
        finally:
            if self.executor is not None:
                self.executor.shutdown(timeout_sec=1)
            if self.thread is not None:
                self.thread.join(timeout=1)
            if self.node is not None:
                self.node.destroy_node()
            if self.context.ok():
                self.context.shutdown()
