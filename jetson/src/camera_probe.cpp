#include "camera_products.h"
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <librealsense2/rs.hpp>
#include <librealsense2/rsutil.h>
#include <opencv2/core.hpp>
#include <opencv2/imgcodecs.hpp>
#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <csignal>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <vector>

namespace fs = std::filesystem;
static volatile std::sig_atomic_t running = 1;
static void stop(int) { running = 0; }
static void intrinsics(cv::FileStorage& f, const char* name, const rs2_intrinsics& k) {
    f << name << "{" << "width" << k.width << "height" << k.height
      << "fx" << k.fx << "fy" << k.fy << "ppx" << k.ppx << "ppy" << k.ppy
      << "distortion_model" << rs2_distortion_to_string(k.model) << "coefficients" << "[";
    for (float v : k.coeffs) f << v;
    f << "]" << "}";
}
static void image(const fs::path& path, const cv::Mat& data) {
    const auto tmp = path.parent_path() / ("tmp-" + path.filename().string());
    const std::vector<int> options = path.extension() == ".jpg" ? std::vector<int>{cv::IMWRITE_JPEG_QUALITY, 80} : std::vector<int>{};
    if (!cv::imwrite(tmp.string(), data, options)) throw std::runtime_error("Image write failed");
    fs::rename(tmp, path);
}
static void point_cloud(const fs::path& output, const rs2::depth_frame& depth, const cv::Mat& rgb) {
    const auto k = depth.get_profile().as<rs2::video_stream_profile>().get_intrinsics();
    std::vector<std::array<float, 3>> points;
    std::vector<std::array<unsigned char, 3>> colors;
    std::vector<std::array<unsigned short, 2>> pixels;
    for (int y = 0; y < depth.get_height(); y += 4) {
        for (int x = 0; x < depth.get_width(); x += 4) {
            const float distance = depth.get_distance(x, y);
            if (!(distance > 0.1f && distance < 2.0f)) continue;
            const float pixel[] = {static_cast<float>(x), static_cast<float>(y)};
            std::array<float, 3> point;
            rs2_deproject_pixel_to_point(point.data(), &k, pixel, distance);
            if (!std::all_of(point.begin(), point.end(), [](float value) { return std::isfinite(value); })) continue;
            const auto color = rgb.at<cv::Vec3b>(y, x);
            points.push_back(point);
            colors.push_back({color[0], color[1], color[2]});
            pixels.push_back({static_cast<unsigned short>(x), static_cast<unsigned short>(y)});
        }
    }
    const auto temp = output / "cloud.tmp.ply";
    std::ofstream f(temp, std::ios::binary);
    f << "ply\nformat binary_little_endian 1.0\nelement vertex " << points.size()
      << "\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue"
      << "\nproperty ushort u\nproperty ushort v\nend_header\n";
    for (size_t i = 0; i < points.size(); ++i) {
        f.write(reinterpret_cast<const char*>(points[i].data()), 12);
        f.write(reinterpret_cast<const char*>(colors[i].data()), 3);
        f.write(reinterpret_cast<const char*>(pixels[i].data()), 4);
    }
    f.close();
    if (!f) throw std::runtime_error("Point cloud write failed");
    fs::rename(temp, output / "cloud.ply");
    cv::Mat bgr;
    cv::cvtColor(rgb, bgr, cv::COLOR_RGB2BGR);
    image(output / "cloud-rgb.jpg", bgr);
    cv::FileStorage metadata((output / "cloud-meta.tmp.json").string(), cv::FileStorage::WRITE | cv::FileStorage::FORMAT_JSON);
    struct stat file {};
    if (::stat((output / "cloud.ply").c_str(), &file) != 0) throw std::runtime_error("Published cloud disappeared");
    metadata << "ply_generation" << (std::to_string(file.st_dev) + "/" + std::to_string(file.st_ino) + "/" +
        std::to_string(file.st_ctim.tv_sec) + "/" + std::to_string(file.st_ctim.tv_nsec) + "/" + std::to_string(file.st_size));
    metadata << "coordinate_frame" << "color_optical" << "units" << "metres"
             << "vertices" << static_cast<double>(points.size()) << "stride" << 4
             << "depth_frame_number" << static_cast<double>(depth.get_frame_number());
    intrinsics(metadata, "aligned_depth_intrinsics", k);
    metadata.release();
    fs::rename(output / "cloud-meta.tmp.json", output / "cloud-meta.json");
}
int main(int argc, char** argv) {
    if (argc != 3 && argc != 4) { std::cerr << "Usage: camera-probe OUTPUT_DIRECTORY SECONDS (0=continuous) [PREVIEW_FPS | live]\n"; return 2; }
    const fs::path output = fs::absolute(argv[1]);
    const double seconds = std::stod(argv[2]);
    if (!std::isfinite(seconds) || seconds < 0) return 2;
    fs::create_directories(output);
    std::signal(SIGINT, stop); std::signal(SIGTERM, stop);
    try {
        const auto project_dir = fs::canonical("/proc/self/exe").parent_path().parent_path() / "configs/project";
        const auto private_site = project_dir / "site.local.json";
        const auto site_path = fs::exists(private_site) ? private_site : project_dir / "site.json";
        cv::FileStorage site(site_path.string(), cv::FileStorage::READ | cv::FileStorage::FORMAT_JSON);
        if (!site.isOpened()) throw std::runtime_error("Camera site configuration unavailable");
        const auto settings = site["camera"];
        const std::string serial = settings["serial"];
        const int width = settings["width"], height = settings["height"], sensor_fps = settings["sensor_fps"];
        const double preview_fps = argc == 3 ? double(settings["preview_fps"])
            : std::string(argv[3]) == "live" ? double(settings["publish_fps"]) : std::stod(argv[3]);
        const auto station_enabled = site["network"]["workcell"]["enabled"];
        // Commissioned schema-v1 profiles predate the optional standalone mode.
        if (serial.empty() || (!station_enabled.empty() && static_cast<int>(station_enabled) == 0)) {
            std::cerr << "Camera collection is disabled or no serial is configured.\n";
            return seconds == 0 ? 0 : 2;
        }
        if (width <= 0 || height <= 0 || sensor_fps <= 0 ||
            !std::isfinite(preview_fps) || preview_fps <= 0 || preview_fps > sensor_fps)
            throw std::runtime_error("Invalid camera settings in site profile");
        rs2::pipeline pipeline;
        rs2::config config;
        config.enable_device(serial);
        config.enable_stream(RS2_STREAM_DEPTH, width, height, RS2_FORMAT_Z16, sensor_fps);
        config.enable_stream(RS2_STREAM_COLOR, width, height, RS2_FORMAT_RGB8, sensor_fps);
        auto profile = pipeline.start(config);
        auto device = profile.get_device();
        auto sensor = device.first<rs2::depth_sensor>();
        const float scale = sensor.get_depth_scale();
        auto depth_profile = profile.get_stream(RS2_STREAM_DEPTH).as<rs2::video_stream_profile>();
        auto color_profile = profile.get_stream(RS2_STREAM_COLOR).as<rs2::video_stream_profile>();
        auto extrinsics = depth_profile.get_extrinsics_to(color_profile);
        {
            cv::FileStorage f((output / "calibration.json").string(), cv::FileStorage::WRITE | cv::FileStorage::FORMAT_JSON);
            f << "name" << device.get_info(RS2_CAMERA_INFO_NAME)
              << "serial" << device.get_info(RS2_CAMERA_INFO_SERIAL_NUMBER)
              << "firmware" << device.get_info(RS2_CAMERA_INFO_FIRMWARE_VERSION)
              << "usb" << device.get_info(RS2_CAMERA_INFO_USB_TYPE_DESCRIPTOR)
              << "depth_scale_m" << scale << "sdk_api_version" << RS2_API_VERSION_STR;
            intrinsics(f, "depth_intrinsics", depth_profile.get_intrinsics());
            intrinsics(f, "color_intrinsics", color_profile.get_intrinsics());
            f << "depth_to_color_rotation_column_major" << "[";
            for (float v : extrinsics.rotation) f << v;
            f << "]" << "depth_to_color_translation_m" << "[";
            for (float v : extrinsics.translation) f << v;
            f << "]";
        }
        rs2::align align(RS2_STREAM_COLOR);
        rs2::colorizer colorize;
        for (int i = 0; i < 60; ++i) align.process(pipeline.wait_for_frames(10000));
        const auto started = std::chrono::steady_clock::now();
        double next_publish_s = 0, next_demand_check = 0;
        const bool live_service = seconds == 0 && argc == 4 && std::string(argv[3]) == "live";
        const fs::path requests = "/run/dozo-workbench";
        const int snapshot_lease = live_service ? ::open((output / "snapshot.lease").c_str(),
            O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0644) : -1;
        if (live_service && snapshot_lease < 0) throw std::runtime_error("Cannot publish snapshot lease");
        bool rgb_needed = true, depth_needed = true, raw_needed = true, cloud_needed = true;
        bool demand_driven = false;
        unsigned long long count = 0, gaps = 0, previous = 0, published = 0;
        double minimum_fill = 1.0, maximum_fill = 0.0, sum_fill = 0.0;
        // Continuous monitoring keeps latest frames only; finite tests retain per-frame metrics.
        std::ofstream csv(seconds > 0 ? output / "frames.csv" : fs::path("/dev/null"));
        csv << std::setprecision(17);
        csv << "sample,depth_frame,color_frame,depth_timestamp_ms,color_timestamp_ms,elapsed_s,valid_depth_fraction\n";
        while (running) {
            auto frames = align.process(pipeline.wait_for_frames(10000)).as<rs2::frameset>();
            auto depth = frames.get_depth_frame();
            auto color = frames.get_color_frame();
            if (!depth || !color) throw std::runtime_error("Missing RGB or depth frame");
            const auto now = std::chrono::steady_clock::now();
            const double elapsed = std::chrono::duration<double>(now - started).count();
            ++count;
            if (previous && depth.get_frame_number() > previous + 1) gaps += depth.get_frame_number() - previous - 1;
            previous = depth.get_frame_number();
            cv::Mat raw_depth(depth.get_height(), depth.get_width(), CV_16UC1, const_cast<void*>(depth.get_data()));
            cv::Mat rgb(color.get_height(), color.get_width(), CV_8UC3, const_cast<void*>(color.get_data()));
            const double fill = static_cast<double>(cv::countNonZero(raw_depth)) / raw_depth.total();
            minimum_fill = std::min(minimum_fill, fill); maximum_fill = std::max(maximum_fill, fill); sum_fill += fill;
            if (seconds > 0) csv << count << ',' << depth.get_frame_number() << ',' << color.get_frame_number() << ','
                << depth.get_timestamp() << ',' << color.get_timestamp() << ',' << elapsed << ',' << fill << '\n';
            if (elapsed >= next_publish_s || (seconds > 0 && elapsed >= seconds)) {
                ++published;
                const bool had_raw = raw_needed, had_cloud = cloud_needed;
                if (live_service && elapsed >= next_demand_check) {
                    next_demand_check = elapsed + 0.2;
                    demand_driven = fs::is_directory(requests);
                    rgb_needed = !demand_driven || camera_product_requested(requests, "rgb.request");
                    depth_needed = !demand_driven || camera_product_requested(requests, "depth.request");
                    raw_needed = !demand_driven || camera_product_requested(requests, "sample.request");
                    cloud_needed = !demand_driven || camera_product_requested(requests, "cloud.request") ||
                        fs::exists(requests / "refit.request") || camera_snapshot_reader(snapshot_lease);
                }
                if (rgb_needed) {
                    cv::Mat bgr;
                    cv::cvtColor(rgb, bgr, cv::COLOR_RGB2BGR);
                    image(output / "rgb.jpg", bgr);
                }
                if (depth_needed) {
                    auto colored = colorize.process(depth).as<rs2::video_frame>();
                    cv::Mat colored_rgb(colored.get_height(), colored.get_width(), CV_8UC3, const_cast<void*>(colored.get_data()));
                    cv::Mat colored_bgr;
                    cv::cvtColor(colored_rgb, colored_bgr, cv::COLOR_RGB2BGR);
                    image(output / "depth.jpg", colored_bgr);
                }
                if (raw_needed && (!had_raw || seconds > 0 || published % 15 == 1)) image(output / "depth_raw.png", raw_depth);
                if (published == 1 || (cloud_needed && (!had_cloud || published % 15 == 1))) point_cloud(output, depth, rgb);
                std::vector<unsigned short> values;
                const cv::Rect box(raw_depth.cols/2-20, raw_depth.rows/2-20, 40, 40);
                for (int y=box.y; y<box.y+box.height; ++y)
                    for (int x=box.x; x<box.x+box.width; ++x) if(raw_depth.at<unsigned short>(y,x)) values.push_back(raw_depth.at<unsigned short>(y,x));
                double median = -1;
                if (!values.empty()) { std::nth_element(values.begin(), values.begin()+values.size()/2, values.end()); median = values[values.size()/2]*scale; }
                cv::FileStorage f((output / "status.tmp.json").string(), cv::FileStorage::WRITE | cv::FileStorage::FORMAT_JSON);
                f << "device" << device.get_info(RS2_CAMERA_INFO_NAME) << "serial" << device.get_info(RS2_CAMERA_INFO_SERIAL_NUMBER)
                  << "width" << raw_depth.cols << "height" << raw_depth.rows << "requested_fps" << sensor_fps
                  << "frames" << static_cast<double>(count) << "elapsed_s" << elapsed
                  << "demand_driven" << static_cast<int>(demand_driven) << "cloud_requested" << static_cast<int>(cloud_needed)
                  << "published_frames" << static_cast<double>(published) << "preview_fps" << published/std::max(elapsed,0.001)
                  << "published_unix_ms" << std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count()
                  << "delivered_fps" << count/std::max(elapsed,0.001) << "depth_frame_number_gaps" << static_cast<double>(gaps)
                  << "valid_depth_fraction" << fill << "valid_depth_fraction_mean" << sum_fill/count
                  << "valid_depth_fraction_min" << minimum_fill << "valid_depth_fraction_max" << maximum_fill
                  << "center_40x40_median_m" << median << "depth_scale_m" << scale
                  << "depth_timestamp_ms" << depth.get_timestamp() << "color_timestamp_ms" << color.get_timestamp()
                  << "state" << ((seconds > 0 && elapsed >= seconds) || !running ? "complete" : "running");
                f.release(); fs::rename(output / "status.tmp.json", output / "status.json");
                next_publish_s = (std::floor(elapsed * preview_fps) + 1) / preview_fps;
            }
            if (seconds > 0 && elapsed >= seconds) break;
        }
        if (snapshot_lease >= 0) ::close(snapshot_lease);
        pipeline.stop();
        std::cout << "Camera capture completed: " << count << " aligned frames\n";
        return count && maximum_fill > 0 ? 0 : 1;
    } catch (const std::exception& error) {
        std::ofstream(output / "error.txt") << error.what() << '\n';
        std::cerr << error.what() << '\n'; return 1;
    }
}
